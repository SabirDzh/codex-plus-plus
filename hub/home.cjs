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
    if (!/^[a-z]:[\\/]/i.test(value) || value.slice(3).split(/[\\/]+/).some(part =>
      /[:*?"<>|]/.test(part) || (part !== '.' && part !== '..' && /[. ]$/.test(part))))
      throw Error(label + ' must be an unambiguous local Windows path.');
  }
  return path.resolve(value);
}

function statIfPresent(target) {
  try { return fs.lstatSync(target); }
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
  // The private home must not redirect writes into another profile, including
  // through an existing parent junction. Check absent ancestors too.
  for (let current = target;; current = path.dirname(current)) {
    const stat = statIfPresent(current);
    if (stat?.isSymbolicLink()) throw Error('Destination home must not use a symbolic link or junction.');
    if (stat && !stat.isDirectory()) throw Error('Destination home must be a directory.');
    if (path.dirname(current) === current) break;
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function readMarker(destination) {
  const file = path.join(destination, marker);
  const stat = statIfPresent(file);
  if (!stat) throw Error('Codex++ home already contains uninitialized data; choose a new private home.');
  if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maxMarkerBytes)
    throw Error('Invalid Codex++ home marker; profile has not been changed.');

  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let raw;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(opened, stat) ||
        opened.size < 1 || opened.size > maxMarkerBytes)
      throw Error('Invalid Codex++ home marker; profile has not been changed.');
    const buffer = Buffer.alloc(maxMarkerBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    if (length > maxMarkerBytes) throw Error('Invalid Codex++ home marker; profile has not been changed.');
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
  assertDirectPath(destination);
  return destination;
}

function createCleanHome(destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  assertDirectPath(destination);
  // mkdir is exclusive. Never remove or replace an existing destination,
  // including an empty directory or one created by a concurrent initializer.
  fs.mkdirSync(destination, { mode: 0o700 });
  let directory;
  let temporary;
  let temporaryStat;
  try {
    assertDirectPath(destination);
    directory = fs.lstatSync(destination);
    temporary = path.join(destination, '.home-marker-' + randomUUID() + '.tmp');
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      temporaryStat = fs.fstatSync(fd);
      fs.writeFileSync(fd, markerContents + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }

    // Publish a complete marker atomically without overwriting any existing
    // marker. An interrupted initialization remains uninitialized (fail closed).
    fs.linkSync(temporary, path.join(destination, marker));
    fs.unlinkSync(temporary);
    temporaryStat = null;
    readMarker(destination);
  } catch (error) {
    // Clean up only files we created and only this empty directory. If anything
    // has changed or another writer has placed data inside, leave it untouched.
    if (temporaryStat) {
      try {
        const current = statIfPresent(temporary);
        if (current?.isFile() && sameFile(current, temporaryStat)) fs.unlinkSync(temporary);
      } catch { /* preserve unknown state */ }
    }
    if (directory) {
      try {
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
  destination = prepareDestination(source, destination);
  if (statIfPresent(destination)) {
    readMarker(destination);
    return destination;
  }
  return createCleanHome(destination);
}

function dataDirectory(argv = process.argv, env = process.env) {
  const values = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg.startsWith('--user-data-dir=')) values.push(arg.slice('--user-data-dir='.length));
    else if (arg === '--user-data-dir') {
      const value = argv[++index];
      if (!value || value.startsWith('-')) throw Error('Invalid --user-data-dir argument.');
      values.push(value);
    }
  }
  if (values.length > 1) throw Error('Duplicate --user-data-dir arguments are not supported.');
  if (values.length) return absolutePath(values[0], '--user-data-dir');
  if (env.USER_DATA_DIR !== undefined) return absolutePath(env.USER_DATA_DIR, 'USER_DATA_DIR');
  const fallback = process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'CodexPP')
    : path.join(os.homedir(), 'Library', 'Application Support', 'CodexPP');
  return absolutePath(fallback, 'Default user data directory');
}

// A portable installer never imports the machine's existing CLI credentials.
function initializeEmpty(destination, { source = originalHome() } = {}) {
  return createCleanHome(prepareDestination(source, destination));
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
  const [data, option, ...extra] = process.argv.slice(2);
  if (!data || (option !== undefined && option !== '--empty') || extra.length)
    throw Error('Usage: node hub/home.cjs <absolute-user-data-dir> [--empty]');
  const destination = path.join(absolutePath(data, 'User data directory'), 'codex-home');
  if (option === '--empty') initializeEmpty(destination);
  else initialize({ destination });
  console.log('Codex++ clean private home is ready; existing profiles were not imported.');
}
