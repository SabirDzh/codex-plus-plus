const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initialize, initializeEmpty, activate, dataDirectory } = require('../hub/home.cjs');

const marker = '.codexpp-home.json';

function fixture(t) {
  // Everything is synthetic and lives beneath this test checkout.
  const root = fs.mkdtempSync(path.join(__dirname, '.home-safety-fixture-'));
  t.after(() => {
    if (path.dirname(root) !== __dirname || !path.basename(root).startsWith('.home-safety-fixture-'))
      throw Error('Refusing to clean an unexpected fixture path');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const source = path.join(root, 'cli'), destination = path.join(root, 'data', 'codex-home');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'config.toml'), 'model="synthetic"\n');
  fs.writeFileSync(path.join(source, 'auth.json'), '{"fixture":"not-a-real-secret"}\n');
  return { root, source, destination };
}

function writeMarker(f, contents) {
  fs.mkdirSync(f.destination, { recursive: true });
  fs.writeFileSync(path.join(f.destination, marker), contents);
}

test('first use creates a clean profile; no source auth, config, history, DB, or runtime is copied', t => {
  const f = fixture(t);
  const opaque = 'synthetic canary';
  for (const name of ['history.jsonl', 'session_index.jsonl', '.codex-global-state.json', 'logs_2.sqlite', '.sandbox-secrets'])
    fs.writeFileSync(path.join(f.source, name), opaque);
  for (const name of ['sessions', 'archived_sessions', 'attachments', 'sqlite']) {
    const dir = path.join(f.source, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'canary'), opaque);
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
  fs.writeFileSync(path.join(f.destination, 'history.jsonl'), 'my synthetic history\n');
  fs.writeFileSync(path.join(f.source, 'session_index.jsonl'), 'new source canary');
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
  fs.writeFileSync(path.join(f.destination, 'history.jsonl'), 'synthetic existing data');
  assert.equal(initialize(f), f.destination);
  assert.equal(fs.readFileSync(path.join(f.destination, marker), 'utf8'), clean);
  assert.equal(fs.readFileSync(path.join(f.destination, 'history.jsonl'), 'utf8'), 'synthetic existing data');
});

test('legacy automatic-import profiles are preserved but never activated', t => {
  const f = fixture(t);
  const legacy = '{"version":1,"importedAt":"2026-12-01T00:00:00.000Z"}\n';
  writeMarker(f, legacy);
  fs.writeFileSync(path.join(f.destination, 'history.jsonl'), 'legacy synthetic data');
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
  fs.mkdirSync(path.join(f.destination, marker), { recursive: true });
  assert.throws(() => initialize(f), /marker/i);
  fs.rmdirSync(path.join(f.destination, marker));
  const externalMarker = path.join(f.root, 'external-marker');
  fs.writeFileSync(externalMarker, '{"version":2,"imported":false}');
  fs.linkSync(externalMarker, path.join(f.destination, marker));
  assert.throws(() => initialize(f), /marker/i);
  assert.equal(fs.readFileSync(externalMarker, 'utf8'), '{"version":2,"imported":false}');
});

test('existing uninitialized empty and nonempty homes are preserved and rejected', t => {
  const f = fixture(t);
  fs.mkdirSync(f.destination, { recursive: true });
  assert.throws(() => initialize(f), /uninitialized/i);
  assert.deepEqual(fs.readdirSync(f.destination), []);
  fs.writeFileSync(path.join(f.destination, 'config.toml'), 'keep');
  assert.throws(() => initialize(f), /uninitialized/i);
  assert.equal(fs.readFileSync(path.join(f.destination, 'config.toml'), 'utf8'), 'keep');
});

test('overlapping homes and directory aliases are rejected before writing', t => {
  const f = fixture(t);
  for (const destination of [f.source, path.join(f.source, 'nested'), f.root])
    assert.throws(() => initialize({ source: f.source, destination }), /must be separate/);
  const alias = path.join(f.root, 'alias');
  fs.symlinkSync(f.source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => initialize({ source: f.source, destination: alias }), /must be separate/);
  assert.equal(fs.existsSync(path.join(f.source, marker)), false);
});

test('a redirected destination ancestor is rejected even if it does not overlap the source', t => {
  const f = fixture(t);
  const external = path.join(f.root, 'unrelated');
  const alias = path.join(f.root, 'alias');
  fs.mkdirSync(external);
  fs.symlinkSync(external, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => initialize({ source: f.source, destination: path.join(alias, 'codex-home') }), /symbolic link|junction/i);
  assert.deepEqual(fs.readdirSync(external), []);
});

test('new profile publication failure removes its private temporary marker only', t => {
  const f = fixture(t);
  const parent = path.dirname(f.destination);
  fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, 'keep'), 'unrelated fixture');
  t.mock.method(fs, 'linkSync', () => { throw Error('synthetic marker publication error'); });
  assert.throws(() => initialize(f), /synthetic marker publication error/);
  assert.deepEqual(fs.readdirSync(parent), ['keep']);
  assert.equal(fs.readFileSync(path.join(parent, 'keep'), 'utf8'), 'unrelated fixture');
});

test('a destination that appears concurrently is never replaced', t => {
  const f = fixture(t);
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (dir, options) => {
    if (dir === f.destination) {
      mkdir(dir, options);
      fs.writeFileSync(path.join(dir, 'user-file'), 'concurrent fixture');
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

test('launcher profile args are strict and explicit args override the environment', t => {
  const f = fixture(t);
  const argv = ['electron', '--user-data-dir=' + path.dirname(f.destination)];
  assert.equal(dataDirectory(argv, { USER_DATA_DIR: path.join(f.root, 'wrong') }), path.dirname(f.destination));
  assert.equal(dataDirectory(['electron', '--user-data-dir', f.root], {}), f.root);
  for (const args of [
    ['electron', '--user-data-dir='],
    ['electron', '--user-data-dir'],
    ['electron', '--user-data-dir', '--other-flag'],
    ['electron', '--user-data-dir=relative'],
    ['electron', '--user-data-dir=' + f.root, '--user-data-dir=' + f.root],
  ]) assert.throws(() => dataDirectory(args, {}), /user-data-dir/i);
  assert.throws(() => dataDirectory(['electron'], { USER_DATA_DIR: 'relative' }), /user_data_dir/i);
});

test('activation is repeatable with synthetic environment only, and failure does not change it', t => {
  const f = fixture(t);
  const argv = ['electron', '--user-data-dir=' + path.dirname(f.destination)];
  const env = { CODEX_HOME: f.source, USER_DATA_DIR: path.join(f.root, 'wrong') };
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
    fs.writeFileSync(path.join(f.source, name), 'invalid synthetic database');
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

test('unavailable source root fails with a bounded error instead of recursive overflow', t => {
  const f = fixture(t);
  const missingRoot = path.parse(f.source).root;
  // Mock only source root metadata. Do not touch any real drive or network path.
  const realpath = fs.realpathSync.native;
  const lstat = fs.lstatSync;
  const absent = () => Object.assign(Error('synthetic missing root'), { code: 'ENOENT' });
  t.mock.method(fs.realpathSync, 'native', (target, ...args) => {
    if (target === missingRoot) throw absent();
    return realpath(target, ...args);
  });
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (target === missingRoot) throw absent();
    return lstat(target, ...args);
  });
  assert.throws(() => initialize({ source: missingRoot, destination: f.destination }), /filesystem root is unavailable/i);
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
