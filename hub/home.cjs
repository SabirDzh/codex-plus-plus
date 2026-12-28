const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const marker = '.codexpp-home.json';
const markerContents = '{"version":2,"imported":false}';
const legacyEmptyMarker = '{"version":1,"imported":false}';
const maxMarkerBytes = 4096;

// A drive-letter spelling and POSIX permission modes do not establish local
// volume identity or private Windows ACLs. This source-only revision has no
// reviewed native verifier for those properties or atomic profile ownership
// checks on other platforms. This source-only revision never attempts actual
// profile writes/activation; no caller-controlled override is provided.
// The isolated test runner exercises the remaining logic in a fixture-only VM.
function assertWritableProfileIsolation(_destination) {
  throw Error('Profile initialization is disabled without verified native filesystem isolation (local volume identity and private ownership/ACLs).');
}

function absolutePath(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0'))
    throw Error(label + ' must be a fully qualified absolute path.');
  if (process.platform === 'win32') {
    // A drive-letter spelling only; locality is not established by syntax.
    const parts = value.slice(3).split(/[\\/]/);
    if (!/^[a-z]:[\\/]/i.test(value) || parts.some((part, index) =>
      (!part && index !== parts.length - 1) || part === '.' || part === '..' ||
      /[\x00-\x1f\x7f:*?"<>|]/.test(part) || /[. ]$/.test(part) ||
      /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$|CLOCK\$)$/i.test(part.split('.')[0].trimEnd())))
      throw Error(label + ' must be an unambiguous drive-letter Windows path.');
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
    let resolved;
    try { resolved = fs.realpathSync.native(current); }
    catch (error) {
      // Only a genuinely absent component can have a non-existent ancestor.
      // Access failures and dangling links are not absence.
      if (error.code !== 'ENOENT' || statIfPresent(current)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw Error('Cannot resolve home path: its filesystem root is unavailable.');
      suffix.unshift(path.basename(current));
      current = parent;
      continue;
    }
    // Compare actual directory identities, not a JavaScript case-folded path.
    // NTFS case equivalence need not equal JavaScript Unicode lowercasing,
    // and different spellings/drive aliases can refer to the same directory.
    const ancestors = [];
    for (let candidate = resolved;; candidate = path.dirname(candidate)) {
      const stat = fs.statSync(candidate, { bigint: true });
      if (!stat.isDirectory() || stat.dev === 0n || stat.ino === 0n)
        throw Error('Cannot establish an unambiguous home directory identity.');
      ancestors.push(stat);
      if (path.dirname(candidate) === candidate) break;
    }
    return { ancestors, suffix };
  }
}

function unresolvedOverlap(a, b) {
  if (!sameFile(a.ancestors[0], b.ancestors[0])) return false;
  // Neither absent suffix has an identity yet. On Windows, compare only
  // simple ASCII names; an unresolved Unicode/short-name component is not
  // proven distinct merely because its JavaScript spelling differs.
  for (let index = 0; index < Math.min(a.suffix.length, b.suffix.length); index++) {
    const x = a.suffix[index], y = b.suffix[index];
    if (x === y) continue;
    if (process.platform === 'win32') {
      if (/[^\x20-\x7e]|~/.test(x) || /[^\x20-\x7e]|~/.test(y))
        throw Error('Cannot prove missing Windows home paths are separate.');
      if (x.toLowerCase() === y.toLowerCase()) continue;
    }
    return false;
  }
  return true;
}

function assertSeparate(source, destination) {
  // Even metadata inspection requires a verified isolation boundary.
  assertWritableProfileIsolation(source);
  assertWritableProfileIsolation(destination);
  const a = canonical(absolutePath(source, 'Source home'));
  const b = canonical(absolutePath(destination, 'Destination home'));
  const contains = (parent, child) => parent.suffix.length === 0 &&
    child.ancestors.some(stat => sameFile(stat, parent.ancestors[0]));
  if (contains(a, b) || contains(b, a) ||
      (a.suffix.length && b.suffix.length && unresolvedOverlap(a, b)))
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
    if (stat && (missing || stat.dev === 0n || stat.ino === 0n)) throw Error('Destination home is ambiguous or changed during validation.');
    if (!stat) missing = true;
    snapshot.push({ current, stat });
  }
  return snapshot;
}

function sameFile(a, b) {
  // Node numeric Stats may round distinct 64-bit filesystem identities.
  return typeof a.ino === 'bigint' && typeof a.dev === 'bigint' &&
    a.ino !== 0n && a.dev !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function assertStablePath(snapshot) {
  for (const { current, stat } of snapshot) {
    if (!stat) continue;
    const actual = statIfPresent(current);
    if (!actual?.isDirectory() || actual.isSymbolicLink() || !sameFile(actual, stat))
      throw Error('Destination home changed or redirects through a junction; initialization refused.');
  }
}

function sameMarkerData(a, b) {
  return a.isFile() && b.isFile() && sameFile(a, b) &&
    a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function markerUnchanged(a, b) {
  return a.nlink === 1n && b.nlink === 1n && sameMarkerData(a, b) && a.ctimeNs === b.ctimeNs;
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
    raw = buffer.subarray(0, length).toString('utf8');
  } finally { fs.closeSync(fd); }

  // Only markers issued by clean initialization are accepted. Existing automatic
  // imports may contain credentials, cloud identifiers or live runtime state.
  // Never delete, re-import or activate them silently.
  if (raw === markerContents + '\n' || raw === legacyEmptyMarker + '\n') return;
  let value;
  try { value = JSON.parse(raw); }
  catch { throw Error('Invalid Codex++ home marker; profile has not been changed.'); }
  if (value?.version === 1 && typeof value.importedAt === 'string')
    throw Error('Legacy automatic-import Codex++ home is not activated; its data is preserved. Choose a new private home and use supported sign-in.');
  throw Error('Invalid or unsupported Codex++ home marker; profile has not been changed.');
}

function prepareDestination(source, destination) {
  destination = absolutePath(destination, 'Destination home');
  assertWritableProfileIsolation(destination);
  assertSeparate(source, destination);
  return { destination, snapshot: assertDirectPath(destination) };
}

function assertFreshEntries(destination, snapshot, expected) {
  assertStablePath(snapshot);
  const entries = fs.readdirSync(destination);
  assertStablePath(snapshot);
  const expectedNames = new Set(expected);
  if (entries.length !== expectedNames.size || entries.some(name => !expectedNames.has(name)))
    throw Error('Unexpected concurrent data in a newly created Codex++ home; initialization refused.');
}

function removeOwnedLink(target, snapshot, expected, removedOtherLink = false) {
  if (!target || !expected) return false;
  try {
    assertStablePath(snapshot);
    const current = statIfPresent(target);
    if (!current || !sameMarkerData(current, expected)) return false;
    // A confirmed unlink of our other hardlink can legitimately change ctime
    // and link count, but any other observed mutation means preserve the file.
    const unchanged = current.nlink === expected.nlink && current.ctimeNs === expected.ctimeNs;
    const ownUnlink = removedOtherLink && expected.nlink === 2n && current.nlink === 1n;
    if (!unchanged && !ownUnlink) return false;
    assertStablePath(snapshot);
    fs.unlinkSync(target);
    return true;
  } catch { return false; /* preserve unknown state */ }
}

function createCleanHome(destination, snapshot) {
  // Do not use recursive mkdir: a newly inserted ancestor must never become
  // an implicit parent of the private home.
  for (const entry of snapshot.slice(0, -1)) {
    if (entry.stat) continue;
    assertStablePath(snapshot);
    fs.mkdirSync(entry.current, { mode: 0o700 });
    const created = statIfPresent(entry.current);
    if (!created?.isDirectory() || created.isSymbolicLink() || created.dev === 0n || created.ino === 0n)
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
  let publishedStat;
  let temporaryUnlinked = false;
  const markerPath = path.join(destination, marker);
  try {
    directory = statIfPresent(destination);
    if (!directory?.isDirectory() || directory.isSymbolicLink() || directory.dev === 0n || directory.ino === 0n)
      throw Error('Destination home changed during initialization.');
    snapshot.at(-1).stat = directory;
    assertFreshEntries(destination, snapshot, []);
    temporary = path.join(destination, '.home-marker-' + randomUUID() + '.tmp');
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      temporaryStat = fs.fstatSync(fd, { bigint: true });
      assertStablePath(snapshot);
      fs.writeFileSync(fd, markerContents + '\n');
      fs.fsyncSync(fd);
      const written = fs.fstatSync(fd, { bigint: true });
      if (!written.isFile() || written.nlink !== 1n || !sameFile(written, temporaryStat) ||
          written.size !== BigInt(Buffer.byteLength(markerContents + '\n')))
        throw Error('Temporary Codex++ home marker changed during writing.');
      temporaryStat = written;
    } finally { fs.closeSync(fd); }

    // Publish a complete marker without overwriting any existing marker.
    // Recheck newly created contents before and after publication; these
    // path-based checks detect observed races, not arbitrary hostile replacement.
    assertFreshEntries(destination, snapshot, [path.basename(temporary)]);
    const currentTemporary = statIfPresent(temporary);
    if (!currentTemporary || !markerUnchanged(currentTemporary, temporaryStat))
      throw Error('Temporary Codex++ home marker changed during initialization.');
    assertStablePath(snapshot);
    fs.linkSync(temporary, markerPath);
    assertStablePath(snapshot);
    const published = statIfPresent(markerPath);
    const linkedTemporary = statIfPresent(temporary);
    if (!published || !linkedTemporary || published.nlink !== 2n || linkedTemporary.nlink !== 2n ||
        !sameMarkerData(published, temporaryStat) || !sameMarkerData(linkedTemporary, temporaryStat) ||
        published.ctimeNs !== linkedTemporary.ctimeNs)
      throw Error('Codex++ home marker changed during publication.');
    publishedStat = published;
    temporaryStat = linkedTemporary;
    assertFreshEntries(destination, snapshot, [path.basename(temporary), marker]);
    assertStablePath(snapshot);
    fs.unlinkSync(temporary);
    temporaryUnlinked = true;
    assertStablePath(snapshot);
    const singleLink = statIfPresent(markerPath);
    if (!singleLink || singleLink.nlink !== 1n || !sameMarkerData(singleLink, publishedStat))
      throw Error('Codex++ home marker changed after publication.');
    publishedStat = singleLink;
    assertFreshEntries(destination, snapshot, [marker]);
    readMarker(destination, snapshot);
    assertFreshEntries(destination, snapshot, [marker]);
    const finalMarker = statIfPresent(markerPath);
    if (!finalMarker || !markerUnchanged(finalMarker, publishedStat))
      throw Error('Codex++ home marker changed during final verification.');
    assertStablePath(snapshot);
  } catch (error) {
    // A failed final verification must not be committed as a reusable clean
    // marker. Revoke only our own published link if its identity is still
    // established; never remove an unknown marker or any concurrent data.
    const removedPublished = removeOwnedLink(markerPath, snapshot, publishedStat, temporaryUnlinked);
    removeOwnedLink(temporary, snapshot, temporaryStat, removedPublished);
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
  const switchPattern = /^(?:--|-|\/)(user-data-dir|single-argument)(?:=|$)/i;
  // Chromium trims native arguments (including Windows Unicode whitespace).
  // Reject ambiguous alternative spellings and shell single-argument syntax
  // rather than guessing which profile the native application would select.
  const trimNative = value => value.replace(/^[\s\u0085\u180e]+|[\s\u0085\u180e]+$/gu, '');
  if (!Array.isArray(argv) || !argv.length ||
      argv.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      !trimNative(argv[0]) || switchPattern.test(trimNative(argv[0])) || trimNative(argv[0]) === '--')
    throw Error('Invalid --user-data-dir arguments.');
  const values = [];
  let terminated = false;
  for (const raw of argv.slice(1)) {
    const arg = trimNative(raw);
    if (arg === '--') {
      if (raw !== arg) throw Error('Ambiguous --user-data-dir argument terminator.');
      terminated = true;
      continue;
    }
    const match = switchPattern.exec(arg);
    if (!match) continue;
    if (terminated || raw !== arg || !arg.startsWith('--user-data-dir='))
      throw Error('Use one explicit --user-data-dir=<absolute-profile-path> argument; ambiguous native switches are not allowed.');
    values.push(arg.slice('--user-data-dir='.length));
  }
  if (values.length !== 1) throw Error('Exactly one explicit --user-data-dir profile is required.');
  const selected = absolutePath(values[0], '--user-data-dir');
  if (selected === path.parse(selected).root)
    throw Error('--user-data-dir must identify a profile directory, not its filesystem root.');
  if (env.USER_DATA_DIR !== undefined) {
    const inherited = absolutePath(env.USER_DATA_DIR, 'USER_DATA_DIR profile');
    // An inherited profile conflict must fail closed. Case-folding by
    // JavaScript can collapse different paths on an actual NTFS volume.
    if (selected !== inherited)
      throw Error('USER_DATA_DIR disagrees with the explicit --user-data-dir profile.');
  }
  return selected;
}

// The fixture-only VM exercises clean initialization; production always refuses.
function initializeEmpty(destination, { source = originalHome() } = {}) {
  const prepared = prepareDestination(source, destination);
  return createCleanHome(prepared.destination, prepared.snapshot);
}

function activate({ argv = process.argv, env = process.env, defaultHome = path.join(os.homedir(), '.codex') } = {}) {
  const data = dataDirectory(argv, env);
  const destination = path.join(data, 'codex-home');
  assertWritableProfileIsolation(destination);
  const original = absolutePath(defaultHome, 'Original home');
  // Repeated activation may legitimately inherit this exact private home.
  // All other inherited homes must also be distinct, before any writes.
  if (env.CODEX_HOME !== undefined) {
    const inherited = absolutePath(env.CODEX_HOME, 'Inherited CODEX_HOME');
    if (inherited !== destination) assertSeparate(inherited, destination);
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
