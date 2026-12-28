const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const marker = '.codexpp-home.json';
const markerContents = '{"version":2,"imported":false}';
const legacyEmptyMarker = '{"version":1,"imported":false}';
const maxMarkerBytes = 4096;

function absolutePath(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0'))
    throw Error(label + ' must be a fully qualified absolute path.');
  if (process.platform === 'win32') {
    // A drive-local path, not a current-drive-relative, device, UNC or ADS path.
    const parts = value.slice(3).split(/[\\/]/);
    if (!/^[a-z]:[\\/]/i.test(value) || parts.some((part, index) =>
      (!part && index !== parts.length - 1) || part === '.' || part === '..' ||
      /[\x00-\x1f\x7f:*?"<>|]/.test(part) || /[. ]$/.test(part) ||
      /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$|CLOCK\$)$/i.test(part.split('.')[0].trimEnd())))
      throw Error(label + ' must be an unambiguous local Windows path.');
  }
  return path.resolve(value);
}

function statIfPresent(target) {
  try { return fs.lstatSync(target, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function canonical(target) {
  let current = target;
  const suffix = [];
  for (;;) {
    try {
      const resolved = path.join(fs.realpathSync.native(current), ...suffix);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    } catch (error) {
      // Only a genuinely absent component can have a non-existent ancestor.
      // Access failures and dangling links are not absence.
      if (error.code !== 'ENOENT' || statIfPresent(current)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw Error('Cannot resolve home path: its filesystem root is unavailable.');
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function assertSeparate(source, destination) {
  const a = canonical(absolutePath(source, 'Source home'));
  const b = canonical(absolutePath(destination, 'Destination home'));
  if (contains(a, b) || contains(b, a))
    throw Error('Codex++ home must be separate from the original CODEX_HOME.');
}

function assertDirectPath(target) {
  // Inspect ancestors before descendants, so an existing parent junction
  // does not redirect even marker metadata reads to another profile.
  const ancestors = [];
  for (let current = target;; current = path.dirname(current)) {
    ancestors.unshift(current);
    if (path.dirname(current) === current) break;
  }
  const snapshot = [];
  let missing = false;
  for (const current of ancestors) {
    const stat = statIfPresent(current);
    if (stat?.isSymbolicLink()) throw Error('Destination home must not use a symbolic link or junction.');
    if (stat && !stat.isDirectory()) throw Error('Destination home must be a directory.');
    if (stat && (missing || stat.ino === 0n)) throw Error('Destination home is ambiguous or changed during validation.');
    if (!stat) missing = true;
    snapshot.push({ current, stat });
  }
  return snapshot;
}

function sameFile(a, b) {
  // Node numeric Stats may round distinct 64-bit filesystem identities.
  return typeof a.ino === 'bigint' && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function assertStablePath(snapshot) {
  for (const { current, stat } of snapshot) {
    if (!stat) continue;
    const actual = statIfPresent(current);
    if (!actual?.isDirectory() || actual.isSymbolicLink() || !sameFile(actual, stat))
      throw Error('Destination home changed or redirects through a junction; initialization refused.');
  }
}

function markerUnchanged(a, b) {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n &&
    sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readMarker(destination, snapshot) {
  assertStablePath(snapshot);
  const file = path.join(destination, marker);
  const stat = statIfPresent(file);
  if (!stat) throw Error('Codex++ home already contains uninitialized data; choose a new private home.');
  if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(maxMarkerBytes))
    throw Error('Invalid Codex++ home marker; profile has not been changed.');

  assertStablePath(snapshot);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let raw;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!markerUnchanged(opened, stat))
      throw Error('Invalid or changed Codex++ home marker; profile has not been changed.');
    assertStablePath(snapshot);
    const buffer = Buffer.alloc(maxMarkerBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    const final = fs.fstatSync(fd, { bigint: true });
    assertStablePath(snapshot);
    const named = statIfPresent(file);
    if (length > maxMarkerBytes || BigInt(length) !== opened.size || !markerUnchanged(final, opened) ||
        !named || !markerUnchanged(named, opened))
      throw Error('Invalid or changed Codex++ home marker; profile has not been changed.');
    assertStablePath(snapshot);
    raw = buffer.subarray(0, length).toString('utf8').trim();
  } finally { fs.closeSync(fd); }

  // Only markers issued by clean initialization are accepted. Existing automatic
  // imports may contain credentials, cloud identifiers or live runtime state.
  // Never delete, re-import or activate them silently.
  if (raw === markerContents || raw === legacyEmptyMarker) return;
  let value;
  try { value = JSON.parse(raw); }
  catch { throw Error('Invalid Codex++ home marker; profile has not been changed.'); }
  if (value?.version === 1 && typeof value.importedAt === 'string')
    throw Error('Legacy automatic-import Codex++ home is not activated; its data is preserved. Choose a new private home and use supported sign-in.');
  throw Error('Invalid or unsupported Codex++ home marker; profile has not been changed.');
}

function prepareDestination(source, destination) {
  destination = absolutePath(destination, 'Destination home');
  assertSeparate(source, destination);
  return { destination, snapshot: assertDirectPath(destination) };
}

function createCleanHome(destination, snapshot) {
  // Do not use recursive mkdir: a newly inserted ancestor must never become
  // an implicit parent of the private home.
  for (const entry of snapshot.slice(0, -1)) {
    if (entry.stat) continue;
    assertStablePath(snapshot);
    fs.mkdirSync(entry.current, { mode: 0o700 });
    const created = statIfPresent(entry.current);
    if (!created?.isDirectory() || created.isSymbolicLink() || created.ino === 0n)
      throw Error('Destination home parent changed during initialization.');
    entry.stat = created;
    assertStablePath(snapshot);
  }
  assertStablePath(snapshot);
  // mkdir is exclusive. Never remove or replace an existing destination,
  // including an empty directory or one created by a concurrent initializer.
  fs.mkdirSync(destination, { mode: 0o700 });
  let directory;
  let temporary;
  let temporaryStat;
  try {
    directory = statIfPresent(destination);
    if (!directory?.isDirectory() || directory.isSymbolicLink() || directory.ino === 0n)
      throw Error('Destination home changed during initialization.');
    snapshot.at(-1).stat = directory;
    assertStablePath(snapshot);
    temporary = path.join(destination, '.home-marker-' + randomUUID() + '.tmp');
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      temporaryStat = fs.fstatSync(fd, { bigint: true });
      assertStablePath(snapshot);
      fs.writeFileSync(fd, markerContents + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }

    // Publish a complete marker atomically without overwriting any existing
    // marker. An interrupted initialization remains uninitialized (fail closed).
    assertStablePath(snapshot);
    const currentTemporary = statIfPresent(temporary);
    if (!currentTemporary?.isFile() || currentTemporary.nlink !== 1n || !sameFile(currentTemporary, temporaryStat))
      throw Error('Temporary Codex++ home marker changed during initialization.');
    assertStablePath(snapshot);
    fs.linkSync(temporary, path.join(destination, marker));
    assertStablePath(snapshot);
    const published = statIfPresent(path.join(destination, marker));
    const linkedTemporary = statIfPresent(temporary);
    if (!published?.isFile() || !linkedTemporary?.isFile() || published.nlink !== 2n ||
        linkedTemporary.nlink !== 2n || !sameFile(published, temporaryStat) || !sameFile(linkedTemporary, temporaryStat))
      throw Error('Codex++ home marker changed during publication.');
    assertStablePath(snapshot);
    fs.unlinkSync(temporary);
    temporaryStat = null;
    readMarker(destination, snapshot);
  } catch (error) {
    // Clean up only files we created and only this empty directory. If anything
    // has changed or another writer has placed data inside, leave it untouched.
    if (temporaryStat) {
      try {
        assertStablePath(snapshot);
        const current = statIfPresent(temporary);
        if (current?.isFile() && sameFile(current, temporaryStat)) {
          assertStablePath(snapshot);
          fs.unlinkSync(temporary);
        }
      } catch { /* preserve unknown state */ }
    }
    if (directory) {
      try {
        assertStablePath(snapshot);
        const current = statIfPresent(destination);
        if (current?.isDirectory() && !current.isSymbolicLink() && sameFile(current, directory))
          fs.rmdirSync(destination);
      } catch { /* never recursively remove a profile */ }
    }
    throw error;
  }
  return destination;
}

function originalHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function initialize({ source = originalHome(), destination, importHistory = false }) {
  if (importHistory !== false)
    throw Error('Automatic or direct history import is not supported. Use a separately reviewed history-only export/import.');
  const prepared = prepareDestination(source, destination);
  if (prepared.snapshot.at(-1).stat) {
    readMarker(prepared.destination, prepared.snapshot);
    return prepared.destination;
  }
  return createCleanHome(prepared.destination, prepared.snapshot);
}

function dataDirectory(argv = process.argv, env = process.env) {
  // Only the exact explicit spelling recognized by the launcher is accepted.
  // Never guess a profile or silently override a conflicting inherited value.
  if (!Array.isArray(argv) || argv.some(arg => typeof arg !== 'string'))
    throw Error('Invalid --user-data-dir arguments.');
  const values = [];
  let terminated = false;
  for (const arg of argv) {
    if (arg === '--') terminated = true;
    if (!/^--user-data-dir(?:=|$)/i.test(arg)) continue;
    if (terminated || !arg.startsWith('--user-data-dir='))
      throw Error('Use one explicit --user-data-dir=<absolute-profile-path> argument.');
    values.push(arg.slice('--user-data-dir='.length));
  }
  if (values.length !== 1) throw Error('Exactly one explicit --user-data-dir profile is required.');
  const selected = absolutePath(values[0], '--user-data-dir');
  if (selected === path.parse(selected).root)
    throw Error('--user-data-dir must identify a profile directory, not its filesystem root.');
  if (env.USER_DATA_DIR !== undefined) {
    const inherited = absolutePath(env.USER_DATA_DIR, 'USER_DATA_DIR profile');
    const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
    if (normalize(selected) !== normalize(inherited))
      throw Error('USER_DATA_DIR disagrees with the explicit --user-data-dir profile.');
  }
  return selected;
}

// Exported clean initialization remains available for synthetic source tests.
function initializeEmpty(destination, { source = originalHome() } = {}) {
  const prepared = prepareDestination(source, destination);
  return createCleanHome(prepared.destination, prepared.snapshot);
}

function activate({ argv = process.argv, env = process.env, defaultHome = path.join(os.homedir(), '.codex') } = {}) {
  const data = dataDirectory(argv, env);
  const destination = path.join(data, 'codex-home');
  const original = absolutePath(defaultHome, 'Original home');
  // Repeated activation may legitimately inherit this exact private home.
  // All other inherited homes must also be distinct, before any writes.
  if (env.CODEX_HOME !== undefined) {
    const inherited = absolutePath(env.CODEX_HOME, 'Inherited CODEX_HOME');
    if (canonical(inherited) !== canonical(destination)) assertSeparate(inherited, destination);
  }
  initialize({ source: original, destination });
  env.USER_DATA_DIR = data;
  env.CODEX_HOME = destination;
  return destination;
}

module.exports = { initialize, initializeEmpty, activate, dataDirectory, assertSeparate };

if (require.main === module) {
  console.error('Direct home initialization is disabled in this source-only safety revision.');
  process.exitCode = 78;
}
