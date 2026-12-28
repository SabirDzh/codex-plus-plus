const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { createRequire } = require('node:module');
const homeFile = require.resolve('../hub/home.cjs');
const productionHome = require(homeFile);
const { dataDirectory } = productionHome;
const marker = '.codexpp-home.json';

// Production entrypoints refuse without native isolation verification.
// Exercise the underlying algorithm against real synthetic FS data using a
// private lexical replacement only in this VM. Production exports, config,
// env and argv expose no test override. Every allowed destination is limited
// to a live fixture created by this test runner under this checkout.
const liveFixtures = new Map();
// Capture metadata/cleanup primitives before tests install fault-injection
// mocks. Cleanup never uses recursive removal or discovers/adopts new entries.
const native = {
  lstat: fs.lstatSync.bind(fs),
  realpath: fs.realpathSync.native.bind(fs.realpathSync),
  unlink: fs.unlinkSync.bind(fs),
  rmdir: fs.rmdirSync.bind(fs),
  write: fs.writeFileSync.bind(fs),
  rename: fs.renameSync.bind(fs)
};
function identityAt(target) {
  let stat;
  try { stat = native.lstat(target, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const type = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : null;
  if (!type || stat.dev === 0n || stat.ino === 0n)
    throw Error('Unexpected synthetic fixture filesystem identity.');
  return { dev: stat.dev, ino: stat.ino, type };
}
function sameIdentity(a, b) {
  return a && b && a.dev !== 0n && a.ino !== 0n &&
    a.dev === b.dev && a.ino === b.ino && a.type === b.type;
}
function within(root, candidate) {
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}
function fixtureState(candidate) {
  if (typeof candidate !== 'string' || path.resolve(candidate) !== candidate)
    throw Error('Synthetic fixture operation requires an exact absolute path.');
  for (const [root, state] of liveFixtures)
    if (within(root, candidate)) return state;
  throw Error('Synthetic fixture isolation refused a path outside a live test fixture.');
}
function verifyRoot(state) {
  if (!sameIdentity(identityAt(state.root), state.entries.get(state.root)) ||
      native.realpath(state.root) !== state.canonical)
    throw Error('Synthetic fixture root changed; refusing cleanup or mutation.');
}
function verifyOwned(state, candidate) {
  verifyRoot(state);
  if (!within(state.root, candidate)) throw Error('Synthetic fixture path escaped its root.');
  const chain = [];
  for (let current = candidate; current !== state.root; current = path.dirname(current))
    chain.unshift(current);
  // Root first: do not even lstat a descendant through a replaced ancestor.
  for (const current of chain) {
    const expected = state.entries.get(current);
    const actual = identityAt(current);
    if (!sameIdentity(actual, expected) || (current !== candidate && actual.type !== 'directory'))
      throw Error('Synthetic fixture path changed or is not owned: ' + current);
  }
}
function assertFixtureDestination(destination) {
  verifyRoot(fixtureState(destination));
}
function recordCreated(state, candidate) {
  verifyOwned(state, path.dirname(candidate));
  const actual = identityAt(candidate);
  if (!actual) throw Error('Created fixture path disappeared.');
  const prior = state.entries.get(candidate);
  if (prior && !sameIdentity(prior, actual)) throw Error('Created fixture path was replaced.');
  state.entries.set(candidate, actual);
}
function expectAbsent(state, candidate) {
  verifyOwned(state, path.dirname(candidate));
  if (identityAt(candidate)) throw Object.assign(Error('Synthetic fixture target already exists.'), { code: 'EEXIST' });
}
function trackedMutation(name, operation, args) {
  // A descriptor write targets a file already created via tracked exclusive
  // open; no named path is adopted by descriptor writes.
  if (name === 'writeFileSync' && typeof args[0] === 'number') return operation(...args);
  const target = name === 'linkSync' || name === 'symlinkSync' || name === 'renameSync' ? args[1] : args[0];
  const state = fixtureState(target);
  if (name === 'renameSync') {
    const from = args[0];
    if (fixtureState(from) !== state) throw Error('Cross-fixture renames are not allowed.');
    verifyOwned(state, from);
    expectAbsent(state, target);
    const moved = [...state.entries].filter(([candidate]) => within(from, candidate));
    const result = operation(...args);
    for (const [candidate, expected] of moved) {
      const next = target + candidate.slice(from.length);
      if (!sameIdentity(identityAt(next), expected))
        throw Error('Renamed fixture entry changed identity.');
      state.entries.delete(candidate);
      state.entries.set(next, expected);
    }
    return result;
  }
  if (name === 'unlinkSync' || name === 'rmdirSync') {
    verifyOwned(state, target);
    const result = operation(...args);
    state.entries.delete(target);
    return result;
  }
  if (name === 'openSync' && args[1] !== 'wx') {
    // Marker reads inside the fixture are not ownership-creating operations.
    verifyOwned(state, target);
    return operation(...args);
  }
  if (name === 'writeFileSync') {
    verifyOwned(state, path.dirname(target));
    const actual = identityAt(target);
    if (actual) verifyOwned(state, target);
    else {
      expectAbsent(state, target);
      // Do not adopt an unrelated writer's file if it appears after validation.
      const options = typeof args[2] === 'string' ? { encoding: args[2] } : (args[2] || {});
      args = [target, args[1], { ...options, flag: 'wx' }];
    }
    const result = operation(...args);
    recordCreated(state, target);
    return result;
  }
  if (name === 'mkdirSync' && args[1]?.recursive)
    throw Error('Use exclusive fixture directory creation, not recursive mkdir.');
  if (name === 'linkSync' || name === 'symlinkSync') {
    if (fixtureState(args[0]) !== state) throw Error('Cross-fixture links are not allowed.');
    verifyOwned(state, args[0]);
  }
  expectAbsent(state, target);
  const result = operation(...args);
  recordCreated(state, target);
  return result;
}
const trackedNames = new Set(['mkdirSync', 'writeFileSync', 'openSync', 'linkSync',
  'symlinkSync', 'renameSync', 'unlinkSync', 'rmdirSync']);
function verifyMetadataPath(candidate, allowAncestors = false) {
  if (typeof candidate !== 'string' || path.resolve(candidate) !== candidate)
    throw Error('Synthetic fixture metadata requires an exact absolute path.');
  for (const [root, state] of liveFixtures) {
    if (within(root, candidate)) {
      verifyRoot(state);
      const parents = [];
      for (let current = path.dirname(candidate); within(root, current) && current !== root; current = path.dirname(current))
        parents.unshift(current);
      for (const current of parents) {
        const actual = identityAt(current);
        if (!actual) break;
        // A tracked link can only target an owned path in this same fixture.
        if (!sameIdentity(actual, state.entries.get(current)))
          throw Error('Synthetic fixture metadata refused an unexpected ancestor.');
        if (actual.type === 'link') break;
      }
      return;
    }
    if (allowAncestors && within(candidate, root)) return;
  }
  throw Error('Synthetic fixture metadata refused a path outside a live test fixture.');
}
const fixtureFs = new Proxy(fs, { get(object, name) {
  if (trackedNames.has(name)) return (...args) => trackedMutation(name, object[name].bind(object), args);
  if (name === 'statSync' || name === 'lstatSync')
    return (candidate, ...args) => {
      verifyMetadataPath(candidate, true);
      return object[name](candidate, ...args);
    };
  if (name === 'realpathSync') {
    const resolve = (candidate, ...args) => {
      verifyMetadataPath(candidate);
      const result = object.realpathSync.native(candidate, ...args);
      if (typeof result !== 'string' || fixtureState(result) !== fixtureState(candidate))
        throw Error('Synthetic fixture realpath escaped its registered root.');
      return result;
    };
    return Object.assign(resolve, { native: resolve });
  }
  if (name === 'readFileSync' || name === 'readdirSync')
    return (candidate, ...args) => {
      verifyOwned(fixtureState(candidate), candidate);
      return object[name](candidate, ...args);
    };
  if (['constants', 'fstatSync', 'readSync', 'fsyncSync', 'closeSync'].includes(name))
    return Reflect.get(object, name);
  throw Error('Unexpected synthetic fixture filesystem operation: ' + String(name));
} });
// Fault-injection callbacks can capture a tracked original before installing
// a mock, so even a create-and-then-throw scenario records the test-owned file.
function captureTracked(name) {
  const operation = fs[name].bind(fs);
  return (...args) => trackedMutation(name, operation, args);
}
function ensureFixtureDirectory(target) {
  const state = fixtureState(target);
  if (identityAt(target)) { verifyOwned(state, target); return; }
  ensureFixtureDirectory(path.dirname(target));
  fixtureFs.mkdirSync(target);
}
function cleanupFixture(root) {
  const state = fixtureState(root);
  verifyRoot(state);
  const blocked = [];
  const names = [...state.entries.keys()].sort((a, b) => b.length - a.length);
  for (const candidate of names) {
    try {
      const expected = state.entries.get(candidate);
      if (candidate !== root) verifyOwned(state, path.dirname(candidate));
      const actual = identityAt(candidate);
      if (!actual) { state.entries.delete(candidate); continue; }
      verifyOwned(state, candidate);
      // Nonrecursive rmdir fails when any unknown contents remain. Symlinks
      // are unlinked as links; their targets are never traversed or deleted.
      if (expected.type === 'directory') native.rmdir(candidate);
      else native.unlink(candidate);
      state.entries.delete(candidate);
    } catch (error) {
      blocked.push({ candidate, reason: error.message });
    }
  }
  if (!blocked.length && !state.entries.size) liveFixtures.delete(root);
  return blocked;
}
const syntheticModule = { exports: {} };
const loadSynthetic = compileFunction(
  fs.readFileSync(homeFile, 'utf8') + '\nassertWritableProfileIsolation = fixtureGuard;\n',
  ['require', 'module', 'exports', 'fixtureGuard'], { filename: homeFile });
const syntheticRequire = name => name === 'node:fs' ? fixtureFs : createRequire(homeFile)(name);
loadSynthetic(syntheticRequire, syntheticModule, syntheticModule.exports, assertFixtureDestination);
const { initialize, initializeEmpty, activate, assertSeparate } = syntheticModule.exports;

function fixture(t) {
  // Everything is synthetic and lives beneath this test checkout.
  const root = fs.mkdtempSync(path.join(__dirname, '.home-safety-fixture-'));
  const identity = identityAt(root);
  const canonical = native.realpath(root);
  if (path.dirname(root) !== __dirname || !path.basename(root).startsWith('.home-safety-fixture-') ||
      path.dirname(canonical) !== native.realpath(__dirname) || identity?.type !== 'directory')
    throw Error('Unexpected synthetic fixture location or identity');
  liveFixtures.set(root, { root, canonical, entries: new Map([[root, identity]]) });
  t.after(() => {
    if (!liveFixtures.has(root)) return;
    const blocked = cleanupFixture(root);
    if (blocked.length) throw Error('Fixture cleanup preserved unknown or changed data: ' + JSON.stringify(blocked));
  });
  const source = path.join(root, 'cli'), destination = path.join(root, 'data', 'codex-home');
  fixtureFs.mkdirSync(source);
  fixtureFs.writeFileSync(path.join(source, 'config.toml'), 'model="synthetic"\n');
  fixtureFs.writeFileSync(path.join(source, 'auth.json'), '{"fixture":"not-a-real-secret"}\n');
  return { root, source, destination };
}

function writeMarker(f, contents) {
  ensureFixtureDirectory(f.destination);
  fixtureFs.writeFileSync(path.join(f.destination, marker), contents);
}

test('first use creates a clean profile; no source auth, config, history, DB, or runtime is copied', t => {
  const f = fixture(t);
  const opaque = 'synthetic canary';
  for (const name of ['history.jsonl', 'session_index.jsonl', '.codex-global-state.json', 'logs_2.sqlite', '.sandbox-secrets'])
    fixtureFs.writeFileSync(path.join(f.source, name), opaque);
  for (const name of ['sessions', 'archived_sessions', 'attachments', 'sqlite']) {
    const dir = path.join(f.source, name);
    fixtureFs.mkdirSync(dir);
    fixtureFs.writeFileSync(path.join(dir, 'canary'), opaque);
  }
  assert.equal(initialize(f), f.destination);
  assert.deepEqual(fs.readdirSync(f.destination), [marker]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.destination, marker))), { version: 2, imported: false });
  assert.equal(fs.readFileSync(path.join(f.source, 'auth.json'), 'utf8'), '{"fixture":"not-a-real-secret"}\n');
  assert.equal(fs.readFileSync(path.join(f.source, 'sessions', 'canary'), 'utf8'), opaque);
});

test('explicit history import is rejected without reading or creating destinations', t => {
  const f = fixture(t);
  assert.throws(() => initialize({ ...f, importHistory: true }), /import.*not supported/i);
  assert.equal(fs.existsSync(f.destination), false);
});

test('initialized clean profile is reused without changing any existing data', t => {
  const f = fixture(t);
  initialize(f);
  const before = fs.readFileSync(path.join(f.destination, marker));
  fixtureFs.writeFileSync(path.join(f.destination, 'history.jsonl'), 'my synthetic history\n');
  fixtureFs.writeFileSync(path.join(f.source, 'session_index.jsonl'), 'new source canary');
  assert.equal(initialize(f), f.destination);
  assert.deepEqual(fs.readFileSync(path.join(f.destination, marker)), before);
  assert.equal(fs.readFileSync(path.join(f.destination, 'history.jsonl'), 'utf8'), 'my synthetic history\n');
  assert.equal(fs.existsSync(path.join(f.destination, 'session_index.jsonl')), false);
  assert.equal(fs.readFileSync(path.join(f.source, 'session_index.jsonl'), 'utf8'), 'new source canary');
});

test('explicit clean initialization does not overwrite an existing destination', t => {
  const f = fixture(t);
  initializeEmpty(f.destination, { source: f.source });
  assert.throws(() => initializeEmpty(f.destination, { source: f.source }), { code: 'EEXIST' });
  assert.deepEqual(fs.readdirSync(f.destination), [marker]);
});

test('legacy explicitly empty profiles remain readable without migration', t => {
  const f = fixture(t);
  const clean = '{"version":1,"imported":false}\n';
  writeMarker(f, clean);
  fixtureFs.writeFileSync(path.join(f.destination, 'history.jsonl'), 'synthetic existing data');
  assert.equal(initialize(f), f.destination);
  assert.equal(fs.readFileSync(path.join(f.destination, marker), 'utf8'), clean);
  assert.equal(fs.readFileSync(path.join(f.destination, 'history.jsonl'), 'utf8'), 'synthetic existing data');
});

test('legacy automatic-import profiles are preserved but never activated', t => {
  const f = fixture(t);
  const legacy = '{"version":1,"importedAt":"2026-12-01T00:00:00.000Z"}\n';
  writeMarker(f, legacy);
  fixtureFs.writeFileSync(path.join(f.destination, 'history.jsonl'), 'legacy synthetic data');
  assert.throws(() => initialize(f), /legacy.*import/i);
  assert.equal(fs.readFileSync(path.join(f.destination, marker), 'utf8'), legacy);
  assert.equal(fs.readFileSync(path.join(f.destination, 'history.jsonl'), 'utf8'), 'legacy synthetic data');
});

for (const [label, contents] of [
  ['invalid JSON', 'not json'],
  ['unknown version', '{"version":99,"imported":false}'],
  ['unexpected fields', '{"version":2,"imported":false,"unknown":true}'],
  ['oversized JSON', ' '.repeat(10000) + '{"version":2,"imported":false}'],
]) {
  test(label + ' marker does not activate or modify profile', t => {
    const f = fixture(t);
    writeMarker(f, contents);
    assert.throws(() => initialize(f), /marker/i);
    assert.equal(fs.readFileSync(path.join(f.destination, marker), 'utf8'), contents);
  });
}

test('existing marker directories and hardlinked marker files are rejected', t => {
  const f = fixture(t);
  ensureFixtureDirectory(path.join(f.destination, marker));
  assert.throws(() => initialize(f), /marker/i);
  fixtureFs.rmdirSync(path.join(f.destination, marker));
  const externalMarker = path.join(f.root, 'external-marker');
  fixtureFs.writeFileSync(externalMarker, '{"version":2,"imported":false}');
  fixtureFs.linkSync(externalMarker, path.join(f.destination, marker));
  assert.throws(() => initialize(f), /marker/i);
  assert.equal(fs.readFileSync(externalMarker, 'utf8'), '{"version":2,"imported":false}');
});

test('existing uninitialized empty and nonempty homes are preserved and rejected', t => {
  const f = fixture(t);
  ensureFixtureDirectory(f.destination);
  assert.throws(() => initialize(f), /uninitialized/i);
  assert.deepEqual(fs.readdirSync(f.destination), []);
  fixtureFs.writeFileSync(path.join(f.destination, 'config.toml'), 'keep');
  assert.throws(() => initialize(f), /uninitialized/i);
  assert.equal(fs.readFileSync(path.join(f.destination, 'config.toml'), 'utf8'), 'keep');
});

test('overlapping homes and directory aliases are rejected before writing', t => {
  const f = fixture(t);
  for (const destination of [f.source, path.join(f.source, 'nested'), f.root])
    assert.throws(() => initialize({ source: f.source, destination }), /must be separate/);
  const alias = path.join(f.root, 'alias');
  fixtureFs.symlinkSync(f.source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => initialize({ source: f.source, destination: alias }), /must be separate/);
  assert.equal(fs.existsSync(path.join(f.source, marker)), false);
});

test('a redirected destination ancestor is rejected even if it does not overlap the source', t => {
  const f = fixture(t);
  const external = path.join(f.root, 'unrelated');
  const alias = path.join(f.root, 'alias');
  fixtureFs.mkdirSync(external);
  fixtureFs.symlinkSync(external, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => initialize({ source: f.source, destination: path.join(alias, 'codex-home') }), /symbolic link|junction/i);
  assert.deepEqual(fs.readdirSync(external), []);
});

test('new profile publication failure removes its private temporary marker only', t => {
  const f = fixture(t);
  const parent = path.dirname(f.destination);
  fixtureFs.mkdirSync(parent);
  fixtureFs.writeFileSync(path.join(parent, 'keep'), 'unrelated fixture');
  t.mock.method(fs, 'linkSync', () => { throw Error('synthetic marker publication error'); });
  assert.throws(() => initialize(f), /synthetic marker publication error/);
  assert.deepEqual(fs.readdirSync(parent), ['keep']);
  assert.equal(fs.readFileSync(path.join(parent, 'keep'), 'utf8'), 'unrelated fixture');
});

test('a destination that appears concurrently is never replaced', t => {
  const f = fixture(t);
  const mkdir = captureTracked('mkdirSync');
  t.mock.method(fs, 'mkdirSync', (dir, options) => {
    if (dir === f.destination) {
      mkdir(dir, options);
      fixtureFs.writeFileSync(path.join(dir, 'user-file'), 'concurrent fixture');
    }
    return mkdir(dir, options);
  });
  assert.throws(() => initialize(f), { code: 'EEXIST' });
  assert.deepEqual(fs.readdirSync(f.destination), ['user-file']);
  assert.equal(fs.readFileSync(path.join(f.destination, 'user-file'), 'utf8'), 'concurrent fixture');
});

test('first use with missing original home creates a clean profile', t => {
  const f = fixture(t);
  initialize({ source: path.join(f.root, 'absent'), destination: f.destination });
  assert.deepEqual(fs.readdirSync(f.destination), [marker]);
});

test('launcher requires one explicit, unambiguous profile and never silently falls back', t => {
  const f = fixture(t);
  const data = path.dirname(f.destination);
  const argv = ['electron', '--user-data-dir=' + data];
  assert.equal(dataDirectory(argv, {}), data);
  assert.equal(dataDirectory(argv, { USER_DATA_DIR: data }), data);
  assert.throws(() => dataDirectory(argv, { USER_DATA_DIR: path.join(f.root, 'wrong') }), /profile|user.data.dir/i);
  for (const args of [
    ['electron', '--user-data-dir='],
    ['electron', '--user-data-dir'],
    ['electron', '--user-data-dir', f.root],
    ['electron', '--user-data-dir', '--other-flag'],
    ['electron', '--user-data-dir=relative'],
    ['electron', '--user-data-dir=' + f.root, '--user-data-dir=' + f.root],
    ['electron', '--', '--user-data-dir=' + f.root],
    ['electron', '--USER-DATA-DIR=' + f.root],
    ['electron', '--user-data-dir=' + path.parse(f.root).root],
  ]) assert.throws(() => dataDirectory(args, {}), /profile|user.data.dir/i);
  assert.throws(() => dataDirectory(['electron'], {}), /profile|user.data.dir/i);
  assert.throws(() => dataDirectory(['electron'], { USER_DATA_DIR: data }), /profile|user.data.dir/i);
  assert.throws(() => dataDirectory(argv, { USER_DATA_DIR: 'relative' }), /profile|user.data.dir/i);
});

test('Windows device names, illegal controls and raw traversal components cannot select a profile', t => {
  const f = fixture(t);
  if (process.platform !== 'win32') return;
  for (const tail of ['NUL', 'nul.txt', 'COM\u00b9', 'CONOUT$', 'AUX .txt', 'bad\u0001name',
    '.\\child', '..\\child', 'bad.\\child', 'bad \\child', 'bad:stream', 'child\\\\other']) {
    const value = f.root + '\\' + tail;
    assert.throws(() => dataDirectory(['electron', '--user-data-dir=' + value], {}), /Windows|profile|user.data.dir/i, tail);
  }
  assert.equal(dataDirectory(['electron', '--user-data-dir=' + f.root + '\\'], {}), f.root);
});

test('direct CLI is disabled and does not create even a synthetic profile', t => {
  const f = fixture(t);
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(process.execPath, [path.join(__dirname, '../hub/home.cjs'), path.dirname(f.destination), '--empty'],
    { env: { SystemRoot: process.env.SystemRoot || '', CODEX_HOME: f.source }, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /disabled|source.only|not supported/i);
  assert.equal(fs.existsSync(f.destination), false);
});

test('activation is repeatable with synthetic environment only, and failure does not change it', t => {
  const f = fixture(t);
  const argv = ['electron', '--user-data-dir=' + path.dirname(f.destination)];
  const env = { CODEX_HOME: f.source, USER_DATA_DIR: path.dirname(f.destination) };
  const options = { argv, env, defaultHome: f.source };
  assert.equal(activate(options), f.destination);
  assert.equal(activate(options), f.destination);
  assert.deepEqual(env, { CODEX_HOME: f.destination, USER_DATA_DIR: path.dirname(f.destination) });

  const malformed = { CODEX_HOME: f.source, USER_DATA_DIR: path.join(f.root, 'wrong') };
  const bad = { argv: ['electron', '--user-data-dir='], env: malformed, defaultHome: f.source };
  const before = { ...malformed };
  assert.throws(() => activate(bad), /user-data-dir/i);
  assert.deepEqual(malformed, before);
});



test('opaque databases and runtime state are never opened; no source content is read', t => {
  const f = fixture(t);
  for (const name of ['state_5.sqlite', 'thread_history_8.sqlite', 'turn_metadata_3.sqlite', 'goals_1.sqlite', '.codex-global-state.sqlite'])
    fixtureFs.writeFileSync(path.join(f.source, name), 'invalid synthetic database');
  const read = fs.readFileSync;
  const readdir = fs.readdirSync;
  const copy = fs.copyFileSync;
  const isSource = candidate => typeof candidate === 'string' &&
    (candidate === f.source || candidate.startsWith(f.source + path.sep));
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.equal(isSource(file), false, 'source file read');
    return read(file, ...args);
  });
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    assert.equal(isSource(dir), false, 'source directory enumeration');
    return readdir(dir, ...args);
  });
  t.mock.method(fs, 'copyFileSync', (file, ...args) => {
    assert.equal(isSource(file), false, 'source file copy');
    return copy(file, ...args);
  });
  assert.equal(initialize(f), f.destination);
  assert.deepEqual(fs.readdirSync(f.destination), [marker]);
});

test('access failure is not treated as an absent target', t => {
  const f = fixture(t);
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (target === f.destination) throw Object.assign(Error('synthetic access denial'), { code: 'EACCES' });
    return lstat(target, ...args);
  });
  assert.throws(() => initialize(f), { code: 'EACCES' });
  assert.equal(fs.existsSync(path.dirname(f.destination)), false);
});

test('outside source root fails before metadata lookup', t => {
  const f = fixture(t);
  const missingRoot = path.parse(f.source).root;
  // Mock only source root metadata. Do not touch any real drive or network path.
  const realpath = fs.realpathSync.native;
  const lstat = fs.lstatSync;

  t.mock.method(fs.realpathSync, 'native', (target, ...args) => {
    if (target === missingRoot) throw Error("Unexpected filesystem root access.");
    return realpath(target, ...args);
  });
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (target === missingRoot) throw Error("Unexpected filesystem root access.");
    return lstat(target, ...args);
  });
  assert.throws(() => initialize({ source: missingRoot, destination: f.destination }), /synthetic fixture isolation/i);
  assert.equal(fs.existsSync(f.destination), false);
});

test('activation refuses an inherited home alias of an ancestor of the private home', t => {
  const f = fixture(t);
  const args = ['electron', '--user-data-dir=' + path.dirname(f.destination)];
  const env = { CODEX_HOME: path.dirname(f.destination), USER_DATA_DIR: path.dirname(f.destination) };
  const before = { ...env };
  assert.throws(() => activate({ argv: args, env, defaultHome: f.source }), /must be separate/);
  assert.deepEqual(env, before);
  assert.equal(fs.existsSync(f.destination), false);
});

test('marker read fails closed if an ancestor redirects after initial path validation', t => {
  const f = fixture(t);
  initialize(f);
  const parent = path.dirname(f.destination);
  const saved = path.join(f.root, 'saved-parent');
  const other = path.join(f.root, 'unrelated-parent');
  const otherHome = path.join(other, 'codex-home');
  ensureFixtureDirectory(otherHome);
  fixtureFs.writeFileSync(path.join(otherHome, marker), '{"version":2,"imported":false}\n');
  const markerPath = path.join(f.destination, marker);
  const lstat = fs.lstatSync;
  const open = captureTracked('openSync');
  let swapped = false;
  let readsViaAlias = 0;
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (target === markerPath && !swapped) {
      fixtureFs.renameSync(parent, saved);
      fixtureFs.symlinkSync(other, parent, process.platform === 'win32' ? 'junction' : 'dir');
      swapped = true;
    }
    return lstat(target, ...args);
  });
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === markerPath && swapped) readsViaAlias++;
    return open(target, ...args);
  });
  try {
    assert.throws(() => initialize(f), /changed|junction|symbolic link|ambiguous/i);
    assert.equal(readsViaAlias, 0);
  } finally {
    if (swapped) {
      assert.ok(lstat(parent).isSymbolicLink());
      fixtureFs.unlinkSync(parent);
      fixtureFs.renameSync(saved, parent);
    }
  }
  assert.deepEqual(fs.readdirSync(otherHome), [marker]);
});

test('file identity must not collapse distinct 64-bit inode values into the same Number', t => {
  const f = fixture(t);
  initialize(f);
  const markerPath = path.join(f.destination, marker);
  const lstat = fs.lstatSync;
  const fstat = fs.fstatSync;
  const open = captureTracked('openSync');
  let markerFd;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = open(target, ...args);
    if (target === markerPath) markerFd = fd;
    return fd;
  });
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const stat = lstat(target, options);
    if (target === markerPath) stat.ino = options?.bigint ? 9007199254740993n : Number(9007199254740993n);
    return stat;
  });
  t.mock.method(fs, 'fstatSync', (fd, options) => {
    const stat = fstat(fd, options);
    if (fd === markerFd) stat.ino = options?.bigint ? 9007199254740992n : Number(9007199254740992n);
    return stat;
  });
  assert.throws(() => initialize(f), /marker|changed/i);
});

test('marker changed on the same open file during reading is not accepted', t => {
  const f = fixture(t);
  initialize(f);
  const markerPath = path.join(f.destination, marker);
  const read = fs.readSync;
  const open = captureTracked('openSync');
  let markerFd;
  let changed = false;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = open(target, ...args);
    if (target === markerPath) markerFd = fd;
    return fd;
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const count = read(fd, ...args);
    if (fd === markerFd && count > 0 && !changed) {
      changed = true;
      fixtureFs.writeFileSync(markerPath, 'bad');
    }
    return count;
  });
  assert.throws(() => initialize(f), /marker|changed/i);
});

test('conflicting native switch aliases and whitespace are rejected rather than silently ignored', t => {
  const f = fixture(t);
  const a = '--user-data-dir=' + path.dirname(f.destination);
  const b = path.join(f.root, 'other-profile');
  for (const alias of [
    '-user-data-dir=' + b,
    '-USER-DATA-DIR=' + b,
    '  --user-data-dir=' + b,
    ' -- ',
    '--single-argument'
  ]) {
    const args = alias.includes('single-argument') || alias.trim() === '--'
      ? ['electron', alias, a] : ['electron', a, alias];
    assert.throws(() => dataDirectory(args, {}), /user.data.dir|ambiguous|profile/i, alias);
  }
  if (process.platform === 'win32') {
    assert.throws(() => dataDirectory(['electron', a, '/user-data-dir=' + b], {}), /user.data.dir|ambiguous|profile/i);
    assert.throws(() => dataDirectory(['electron', '/single-argument', a], {}), /user.data.dir|ambiguous|profile/i);
  }
});

test('distinct Unicode Windows filesystem identities do not become equal through JS lowercasing', t => {
  const f = fixture(t);
  const a = path.join(f.root, 'profile-K');
  const b = path.join(f.root, 'profile-\u212a');
  fixtureFs.mkdirSync(a);
  try { fixtureFs.mkdirSync(b); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    t.skip('This filesystem aliases the two spellings.');
    return;
  }
  const first = fs.lstatSync(a, { bigint: true });
  const second = fs.lstatSync(b, { bigint: true });
  assert.notEqual(first.ino, second.ino);
  assert.throws(() => dataDirectory(['electron', '--user-data-dir=' + a], { USER_DATA_DIR: b }), /disagrees|profile/i);
  assert.doesNotThrow(() => assertSeparate(a, b));
});

test('post-mkdir concurrent data never receives a clean marker or becomes activated', t => {
  const f = fixture(t);
  const mkdir = captureTracked('mkdirSync');
  const foreign = path.join(f.destination, 'foreign-canary');
  t.mock.method(fs, 'mkdirSync', (target, ...args) => {
    const result = mkdir(target, ...args);
    if (target === f.destination) fixtureFs.writeFileSync(foreign, 'synthetic concurrent data', { flag: 'wx' });
    return result;
  });
  assert.throws(() => initialize(f), /changed|unexpected|concurrent|uninitialized/i);
  assert.deepEqual(fs.readdirSync(f.destination), ['foreign-canary']);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'synthetic concurrent data');
  assert.throws(() => initialize(f), /uninitialized/i);
});

test('post-publication concurrent data does not retain the clean marker', t => {
  const f = fixture(t);
  const link = captureTracked('linkSync');
  const foreign = path.join(f.destination, 'foreign-canary');
  t.mock.method(fs, 'linkSync', (from, to) => {
    const result = link(from, to);
    if (to === path.join(f.destination, marker))
      fixtureFs.writeFileSync(foreign, 'synthetic later writer', { flag: 'wx' });
    return result;
  });
  assert.throws(() => initialize(f), /changed|unexpected|concurrent|uninitialized/i);
  assert.deepEqual(fs.readdirSync(f.destination), ['foreign-canary']);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'synthetic later writer');
  assert.throws(() => initialize(f), /uninitialized/i);
});

test('read failure after clean marker publication does not activate or leave a reusable marker', t => {
  const f = fixture(t);
  const open = captureTracked('openSync');
  const read = fs.readSync;
  let markerFd;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = open(target, ...args);
    if (target === path.join(f.destination, marker)) markerFd = fd;
    return fd;
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    if (fd === markerFd) throw Error('synthetic marker read failure');
    return read(fd, ...args);
  });
  assert.throws(() => initialize(f), /synthetic marker read failure/);
  assert.equal(fs.existsSync(path.join(f.destination, marker)), false);
});

test('production initialization fails closed before touching a fixture without native isolation', t => {
  const f = fixture(t);
  const production = productionHome;
  const argv = ['electron', '--user-data-dir=' + path.dirname(f.destination)];
  const env = { CODEX_HOME: f.source, USER_DATA_DIR: path.dirname(f.destination) };
  const before = { ...env };
  const touched = [];
  for (const [object, name] of [
    [fs.realpathSync, 'native'], [fs, 'statSync'], [fs, 'lstatSync'], [fs, 'mkdirSync'],
    [fs, 'readdirSync'], [fs, 'openSync'], [fs, 'linkSync'], [fs, 'writeFileSync']
  ]) {
    t.mock.method(object, name, () => {
      touched.push(name);
      throw Error('Unexpected production filesystem access in refusal test.');
    });
  }
  assert.throws(() => production.initialize(f), /native.*isolation|isolation.*native/i);
  assert.throws(() => production.initializeEmpty(f.destination, { source: f.source }), /native.*isolation|isolation.*native/i);
  assert.throws(() => production.activate({ argv, env, defaultHome: f.source }), /native.*isolation|isolation.*native/i);
  assert.throws(() => production.assertSeparate(f.source, f.destination), /native.*isolation|isolation.*native/i);
  assert.deepEqual(touched, [], 'production refusal must precede every filesystem lookup or mutation');
  t.mock.restoreAll();
  assert.equal(fs.existsSync(f.destination), false);
  assert.deepEqual(env, before);
});
test('the synthetic runner cannot initialize outside its registered fixture', t => {
  const f = fixture(t);
  const notAFixture = path.join(__dirname, 'not-a-registered-fixture');
  assert.throws(() => initialize({ source: f.source, destination: notAFixture }), /synthetic fixture isolation/i);
});

test('unresolved Windows Unicode and possible short-name aliases fail closed', t => {
  if (process.platform !== 'win32') return;
  const f = fixture(t);
  const pairs = [
    ['missing-K', 'missing-\u212a'],
    ['LongMissingName', 'LONGMI~1']
  ];
  for (const [source, destination] of pairs) {
    assert.throws(() => initialize({
      source: path.join(f.root, source),
      destination: path.join(f.root, destination, 'codex-home')
    }), /separate|unambiguous/i);
    assert.equal(fs.existsSync(path.join(f.root, destination)), false);
  }
});

test('whitespace variants are not accepted as an issued clean marker', t => {
  const f = fixture(t);
  const fake = ' \ufeff{"version":2,"imported":false}\n';
  writeMarker(f, fake);
  assert.throws(() => initialize(f), /marker/i);
  assert.equal(fs.readFileSync(path.join(f.destination, marker), 'utf8'), fake);
});

test('a concurrently modified published marker is preserved rather than deleted as ours', t => {
  const f = fixture(t);
  const link = captureTracked('linkSync');
  const foreignContents = 'foreign marker bytes that must not be removed';
  const markerPath = path.join(f.destination, marker);
  t.mock.method(fs, 'linkSync', (from, to) => {
    const result = link(from, to);
    if (to === markerPath) fixtureFs.writeFileSync(to, foreignContents);
    return result;
  });
  assert.throws(() => initialize(f), /marker.*changed|changed.*marker/i);
  assert.equal(fs.readFileSync(markerPath, 'utf8'), foreignContents);
  assert.throws(() => initialize(f), /marker/i);
});

test('unmodified production module refuses Windows and POSIX runtime contexts before filesystem access', t => {
  // Simulate the other platform without changing process.platform globally or
  // invoking a real desktop. Crucially, do not replace the production guard.
  const sourceText = fs.readFileSync(homeFile, 'utf8');
  const contexts = [
    { platform: 'win32', api: path.win32, root: 'Q:\\synthetic-refusal-only' },
    { platform: 'linux', api: path.posix, root: '/synthetic-refusal-only' }
  ].map(({ platform, api, root }) => {
    const runtimeModule = { exports: {} };
    const runtimeRequire = name => name === 'node:path' ? api : createRequire(homeFile)(name);
    const load = compileFunction(sourceText, ['require', 'module', 'exports', 'process'], { filename: homeFile });
    load(runtimeRequire, runtimeModule, runtimeModule.exports, { platform, env: {}, argv: [] });
    const source = api.join(root, 'source');
    const profile = api.join(root, 'profile');
    return { production: runtimeModule.exports, source, profile, destination: api.join(profile, 'codex-home') };
  });
  const touched = [];
  for (const [object, name] of [
    [fs.realpathSync, 'native'], [fs, 'statSync'], [fs, 'lstatSync'], [fs, 'mkdirSync'],
    [fs, 'readdirSync'], [fs, 'openSync'], [fs, 'linkSync'], [fs, 'writeFileSync']
  ]) {
    // Refuse any accidental access to these deliberately nonexistent mock roots.
    t.mock.method(object, name, () => {
      touched.push(name);
      throw Error('Unexpected production filesystem access in platform refusal test.');
    });
  }
  for (const { production, source, profile, destination } of contexts) {
    const env = { CODEX_HOME: source, USER_DATA_DIR: profile };
    const before = { ...env };
    assert.throws(() => production.initialize({ source, destination }), /native.*isolation|isolation.*native/i);
    assert.throws(() => production.initializeEmpty(destination, { source }), /native.*isolation|isolation.*native/i);
    assert.throws(() => production.activate({ argv: ['electron', '--user-data-dir=' + profile], env, defaultHome: source }),
      /native.*isolation|isolation.*native/i);
    assert.deepEqual(env, before);
  }
  assert.deepEqual(touched, []);
});

test('configurable fixture cleanup preserves untracked ordinary nested files', t => {
  const f = fixture(t);
  const child = path.join(f.root, 'owned-directory');
  fixtureFs.mkdirSync(child);
  const unknown = path.join(child, 'unknown-canary');
  // A deliberate outside-the-tracker synthetic writer; this is not adopted.
  native.write(unknown, 'synthetic concurrent file', { flag: 'wx' });
  const foreignIdentity = identityAt(unknown);
  const blocked = cleanupFixture(f.root);
  assert.ok(blocked.some(entry => entry.candidate === child));
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'synthetic concurrent file');
  assert.ok(sameIdentity(identityAt(unknown), foreignIdentity));
  // The test itself created this canary, so explicit cleanup is safe after
  // proving the cleanup routine did not delete or replace it.
  native.unlink(unknown);
});

test('fixture cleanup preserves a replacement file and untracked moved original', t => {
  const f = fixture(t);
  const owned = path.join(f.root, 'owned-canary');
  const saved = path.join(f.root, 'untracked-saved-canary');
  fixtureFs.writeFileSync(owned, 'synthetic original');
  const originalIdentity = identityAt(owned);
  native.rename(owned, saved);
  native.write(owned, 'synthetic replacement', { flag: 'wx' });
  const replacementIdentity = identityAt(owned);
  assert.equal(sameIdentity(originalIdentity, replacementIdentity), false);
  const blocked = cleanupFixture(f.root);
  assert.ok(blocked.some(entry => entry.candidate === owned));
  assert.equal(fs.readFileSync(owned, 'utf8'), 'synthetic replacement');
  assert.equal(fs.readFileSync(saved, 'utf8'), 'synthetic original');
  assert.ok(sameIdentity(identityAt(owned), replacementIdentity));
  assert.ok(sameIdentity(identityAt(saved), originalIdentity));
  native.unlink(owned);
  native.unlink(saved);
});

test('zero volume identity prevents writing new fixture profiles', t => {
  const f = fixture(t);
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (target, options) => {
    const result = stat(target, options);
    if (target === f.source) result.dev = options?.bigint ? 0n : 0;
    return result;
  });
  assert.throws(() => initialize(f), /unambiguous home directory identity/i);
  assert.equal(fs.existsSync(f.destination), false);
});

test('same zero volume identities cannot certify a marker read', t => {
  const f = fixture(t);
  initialize(f);
  const markerPath = path.join(f.destination, marker);
  const lstat = fs.lstatSync;
  const fstat = fs.fstatSync;
  const open = captureTracked('openSync');
  let markerFd;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    const fd = open(target, ...args);
    if (target === markerPath) markerFd = fd;
    return fd;
  });
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const result = lstat(target, options);
    if (target === markerPath) result.dev = options?.bigint ? 0n : 0;
    return result;
  });
  t.mock.method(fs, 'fstatSync', (fd, options) => {
    const result = fstat(fd, options);
    if (fd === markerFd) result.dev = options?.bigint ? 0n : 0;
    return result;
  });
  assert.throws(() => initialize(f), /marker|changed/i);
});

test('fixture read and metadata facade refuses arbitrary outside paths and unapproved operations', t => {
  const f = fixture(t);
  const outside = path.join(__dirname, 'not-a-registered-fixture');
  const touched = [];
  for (const [object, name] of [[fs.realpathSync, 'native'], [fs, 'statSync'], [fs, 'lstatSync'],
    [fs, 'readdirSync'], [fs, 'readFileSync']]) {
    const original = object[name];
    t.mock.method(object, name, (target, ...args) => {
      if (target === outside) {
        touched.push(name);
        throw Error('Unexpected unregistered path lookup.');
      }
      return original.call(object, target, ...args);
    });
  }
  for (const operation of [
    () => fixtureFs.realpathSync.native(outside),
    () => fixtureFs.statSync(outside),
    () => fixtureFs.lstatSync(outside),
    () => fixtureFs.readdirSync(outside),
    () => fixtureFs.readFileSync(outside)
  ]) assert.throws(operation, /outside a live test fixture/i);
  assert.throws(() => fixtureFs.copyFileSync(f.source, outside), /unexpected synthetic fixture filesystem operation/i);
  assert.deepEqual(touched, []);
});