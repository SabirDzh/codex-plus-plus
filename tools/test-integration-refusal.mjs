import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Deliberately independent of the legacy peer transport tests.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const integration = path.join(root, 'integrations', 'claude-peers');
const owned = new Map();
function identityFromStat(info) {
  assert.ok(!info.isSymbolicLink() && (info.isDirectory() || info.isFile()), 'unexpected fixture type');
  assert.ok(info.dev > 0n && info.ino > 0n && (!info.isFile() || info.nlink === 1n), 'unverifiable fixture identity');
  return { dev: info.dev, ino: info.ino, birth: info.birthtimeNs, directory: info.isDirectory() };
}
function identity(file) { return identityFromStat(fs.lstatSync(file, { bigint: true })); }
function fixtureFor(file) {
  const found = [...owned].find(([dir]) => path.relative(dir, file) !== '' &&
    !path.relative(dir, file).startsWith('..') && !path.isAbsolute(path.relative(dir, file)));
  assert.ok(found, 'not a known synthetic fixture');
  const [dir, records] = found;
  for (let parent = path.dirname(file);; parent = path.dirname(parent)) {
    assert.deepEqual(identity(parent), records.get(parent), 'fixture ancestor changed');
    if (parent === dir) break;
    assert.notEqual(path.dirname(parent), parent, 'fixture outside root');
  }
  return records;
}
function writeOwned(file, content) {
  const records = fixtureFor(file);
  const expected = records.get(file);
  if (expected) assert.deepEqual(identity(file), expected, 'fixture file changed');
  const noFollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(file, expected
    ? fs.constants.O_WRONLY | noFollow
    : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
  try {
    const actual = identityFromStat(fs.fstatSync(fd, { bigint: true }));
    assert.equal(actual.directory, false);
    if (expected) assert.deepEqual(actual, expected, 'fixture changed before write');
    else records.set(file, actual);
    fixtureFor(file);
    assert.deepEqual(identity(file), actual, 'fixture name changed before write');
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, content);
    assert.deepEqual(identityFromStat(fs.fstatSync(fd, { bigint: true })), actual);
    assert.deepEqual(identity(file), actual, 'fixture replaced during write');
  } finally { fs.closeSync(fd); }
}
function mkdirOwned(file) {
  const records = fixtureFor(file);
  fs.mkdirSync(file);
  records.set(file, identity(file));
}
function cleanupOwned(dir) {
  const records = owned.get(dir);
  // Verify all children before deleting anything. Retain any unexpected or
  // replaced object rather than treating a name or prefix as ownership.
  function verify(file) {
    assert.deepEqual(identity(file), records.get(file), 'unknown or replaced fixture entry');
    if (records.get(file).directory) {
      for (const name of fs.readdirSync(file)) verify(path.join(file, name));
    }
  }
  verify(dir);
  for (const [file, expected] of records) assert.deepEqual(identity(file), expected, 'fixture entry missing or replaced');
  for (const [file, expected] of [...records].reverse()) {
    if (file !== dir) fixtureFor(file);
    assert.deepEqual(identity(file), expected, 'fixture changed before cleanup');
    if (expected.directory) fs.rmdirSync(file);
    else fs.unlinkSync(file);
  }
  owned.delete(dir);
}
function safetyFixture(t) {
  const dir = fs.mkdtempSync(path.join(root, '.safety-config-fixture-'));
  owned.set(dir, new Map([[dir, identity(dir)]]));
  t.after(() => cleanupOwned(dir));
  return dir;
}
function syntheticInstallerEnvironment(dir) {
  // A child test cannot inherit credentials, preload hooks (NODE_OPTIONS) or
  // host profile paths. Preserve only basic OS values needed to start Node.
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return {
    ...env,
    CODEX_HOME: dir, HOME: dir, USERPROFILE: dir,
    LOCALAPPDATA: dir, APPDATA: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
  };
}

function runSafetyInstaller(dir, args, { restrictFiles = false } = {}) {
  const script = path.join(integration, 'install.mjs');
  const restriction = restrictFiles ? ['--permission', '--allow-fs-read=' + script] : [];
  const result = spawnSync(process.execPath, [...restriction, script, ...args], {
    encoding: 'utf8', env: syntheticInstallerEnvironment(dir), cwd: dir,
    windowsHide: true, timeout: 10000, maxBuffer: 65536,
  });
  assert.equal(result.error, undefined, 'installer fixture process must start and terminate');
  assert.equal(result.signal, null, 'installer fixture must not be killed');
  return result;
}

function invokeSafetyInstaller(dir, args, mode, before = snapshot(dir), options = {}) {
  const result = runSafetyInstaller(dir, args, options);
  assert.deepEqual(snapshot(dir), before, 'every operation must leave the synthetic profile byte-identical');
  assert.equal(result.status, 78, result.stderr);
  assert.equal(result.stdout, '', 'refusal must not produce misleading success output');
  assert.equal(result.stderr.trim(), mode === 'remove'
    ? '==> claude-peers automatic removal disabled; configuration and files preserved'
    : '==> claude-peers automatic registration disabled; configuration and files preserved');
}

function snapshot(dir) {
  const records = owned.get(dir);
  assert.ok(records, 'not a known fixture');
  function checkTree(file) {
    assert.deepEqual(identity(file), records.get(file), 'unknown or replaced fixture entry');
    if (records.get(file).directory) {
      for (const name of fs.readdirSync(file)) checkTree(path.join(file, name));
    }
  }
  checkTree(dir);
  for (const [file, expected] of records) assert.deepEqual(identity(file), expected);
  const out = Object.create(null);
  for (const [file, expected] of [...records].sort(([a], [b]) => a.localeCompare(b))) {
    if (file === dir) continue;
    fixtureFor(file);
    const child = path.relative(dir, file);
    if (expected.directory) {
      out[child] = { directory: true };
      continue;
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW ?? 0)));
    try {
      const before = fs.fstatSync(fd, { bigint: true });
      assert.deepEqual(identityFromStat(before), expected, 'fixture changed before read');
      const bytes = fs.readFileSync(fd);
      const after = fs.fstatSync(fd, { bigint: true });
      assert.deepEqual(identityFromStat(after), expected, 'fixture changed during read');
      assert.equal(after.size, before.size);
      assert.equal(after.mtimeNs, before.mtimeNs);
      assert.equal(after.ctimeNs, before.ctimeNs);
      fixtureFor(file);
      assert.deepEqual(identity(file), expected);
      out[child] = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    } finally {
      fs.closeSync(fd);
    }
  }
  checkTree(dir);
  return out;
}

test('installer safety preserves an absent config directory in both operations', t => {
  const dir = safetyFixture(t);
  const before = snapshot(dir);
  invokeSafetyInstaller(dir, ['--codex-home', dir], 'install');
  invokeSafetyInstaller(dir, ['--codex-home', dir, '--remove'], 'remove');
  assert.deepEqual(snapshot(dir), before);
});

test('installer safety preserves arbitrary existing TOML, including ambiguous or malformed sections', t => {
  const dir = safetyFixture(t), config = path.join(dir, 'config.toml');
  const cases = [
    'model = "test"\n[mcp_servers.other]\ncommand = "other"\n',
    '[mcp_servers.claude_peers]\ncommand="foreign"\n[ keep ]\nvalue=7\n',
    '[ mcp_servers.claude_peers ]\ncommand="foreign"\n[ keep ]\nvalue=7\n',
    'mcp_servers = { claude_peers = { command = "foreign" } }\n',
    '[mcp_servers.claude_peers]\nargs = [\n [2]\n]\n[keep]\nvalue=7\n',
    '["\\U0001F600"]\nexample=1\n[mcp_servers.claude_peers]\ncommand="foreign"\n',
    'notes="""\n[mcp_servers.claude_peers]\nnot a table\n""""\n[keep]\nvalue=7\n',
    '\uFEFF# arbitrary bytes and CRLF\r\n[mcp_servers.claude_peers]\r\ncommand="foreign"\r\n',
    '[mcp_servers.claude_peers]\ncommand = "broken',
  ];
  for (const original of cases) {
    writeOwned(config, original);
    const before = snapshot(dir);
    invokeSafetyInstaller(dir, ['--codex-home', dir], 'install');
    assert.deepEqual(snapshot(dir), before, 'registration must not mutate config or files');
    invokeSafetyInstaller(dir, ['--codex-home', dir, '--remove'], 'remove');
    assert.deepEqual(snapshot(dir), before, 'removal must not mutate config or files');
  }
});

test('installer safety does not remove unrelated or ambiguous TOML tables', t => {
  const dir = safetyFixture(t);
  writeOwned(path.join(dir, 'config.toml'),
    '[mcp_servers.claude_peers]\ncommand="manual-command"\n[ keep ]\nvalue=42\n');
  const before = snapshot(dir);
  invokeSafetyInstaller(dir, ['--codex-home', dir, '--remove'], 'remove');
  assert.deepEqual(snapshot(dir), before);
});

test('installer safety preserves an existing manually-owned integration and nested files', t => {
  const dir = safetyFixture(t);
  const ownedBySomeoneElse = path.join(dir, 'mcp', 'claude-peers');
  mkdirOwned(path.join(dir, 'mcp')); mkdirOwned(ownedBySomeoneElse); mkdirOwned(path.join(ownedBySomeoneElse, 'nested'));
  writeOwned(path.join(dir, 'config.toml'),
    '[mcp_servers.claude_peers]\ncommand="manual-command"\n' +
    '[mcp_servers.claude_peers.env]\nNAME="example"\n[ keep ]\nvalue=42\n');
  writeOwned(path.join(ownedBySomeoneElse, 'server.mjs'), '// manually owned file\n');
  writeOwned(path.join(ownedBySomeoneElse, 'README.md'), 'custom notes\n');
  writeOwned(path.join(ownedBySomeoneElse, 'nested', 'sentinel.bin'), Buffer.from([0, 1, 2, 255]));
  const before = snapshot(dir);
  for (let run = 0; run < 2; run++) {
    invokeSafetyInstaller(dir, ['--codex-home', dir], 'install');
    assert.deepEqual(snapshot(dir), before);
    invokeSafetyInstaller(dir, ['--codex-home', dir, '--remove'], 'remove');
    assert.deepEqual(snapshot(dir), before);
  }
});

test('installer CLI preserves the synthetic fallback profile', t => {
  const dir = safetyFixture(t);
  writeOwned(path.join(dir, 'config.toml'), '# no automatic integration\n[keep]\nvalue=1\n');
  const before = snapshot(dir);
  invokeSafetyInstaller(dir, [], 'install');
  invokeSafetyInstaller(dir, ['--remove'], 'remove');
  assert.deepEqual(snapshot(dir), before);
});

test('installer CLI help is read-only and distinguishes disabled operations', t => {
  const dir = safetyFixture(t);
  const before = snapshot(dir);
  for (const help of ['--help', '-h']) {
    const result = runSafetyInstaller(dir, [help]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Automatic registration and removal are disabled/);
    assert.deepEqual(snapshot(dir), before);
  }
});

test('installer CLI refuses every mixed or malformed help invocation', t => {
  const dir = safetyFixture(t);
  writeOwned(path.join(dir, 'config.toml'), '# synthetic keep\n');
  const before = snapshot(dir);
  for (const args of [
    ['--remove', '--help'], ['-h', '--remove'], ['--codex-home', '--help'],
    ['--codex-home', '-h'], ['--help', '--codex-home', dir], ['--help', '--help'],
    ['--', '--help'], ['--help', '--unknown'],
  ]) {
    invokeSafetyInstaller(dir, args, args.includes('--remove') ? 'remove' : 'install', before);
  }
});

test('installer safety rejects ambiguous profile arguments without disclosure or mutation', t => {
  const dir = safetyFixture(t);
  const notDirectory = path.join(dir, 'synthetic-private-path-sentinel.txt');
  writeOwned(notDirectory, 'synthetic contents');
  const absent = path.join(dir, 'synthetic-private-path-absent');
  const before = snapshot(dir);
  for (const args of [
    ['--codex-home'], ['--codex-home', ''], ['--codex-home', notDirectory],
    ['--codex-home', absent], ['--unknown', absent], ['--codex-home', absent, '--codex-home', dir],
    ['--codex-home', absent, '--remove'], ['--remove', '--remove'],
  ]) {
    invokeSafetyInstaller(dir, args, args.includes('--remove') ? 'remove' : 'install', before);
  }
  assert.equal(fs.existsSync(absent), false);
});

test('installer safety refusal works even with all profile reads and writes denied by Node', t => {
  const dir = safetyFixture(t);
  writeOwned(path.join(dir, 'config.toml'), '# synthetic inaccessible file\n');
  const before = snapshot(dir);
  // Node grants access only to the installer script, never to the fixture.
  // This tests refusal without granting even read access to a pretend home.
  invokeSafetyInstaller(dir, ['--codex-home', dir], 'install', before, { restrictFiles: true });
  invokeSafetyInstaller(dir, ['--codex-home', dir, '--remove'], 'remove', before, { restrictFiles: true });
});

test('fixture cleanup refuses unknown files and preserves previously owned contents', t => {
  const dir = safetyFixture(t);
  const keep = path.join(dir, 'keep');
  const foreign = path.join(dir, 'foreign');
  writeOwned(keep, 'keep');
  fs.writeFileSync(foreign, 'foreign', { flag: 'wx' });
  const created = identity(foreign);
  try {
    assert.throws(() => snapshot(dir), /unknown or replaced/);
    assert.throws(() => cleanupOwned(dir), /unknown or replaced/);
    assert.equal(fs.readFileSync(keep, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
  } finally {
    assert.deepEqual(identity(foreign), created);
    fs.unlinkSync(foreign);
  }
});

test('fixture cleanup refuses a name whose identity has changed', t => {
  const dir = safetyFixture(t);
  const keep = path.join(dir, 'keep');
  const original = path.join(dir, 'original');
  writeOwned(keep, 'keep');
  fs.renameSync(keep, original);
  fs.writeFileSync(keep, 'replacement', { flag: 'wx' });
  const created = identity(keep);
  try {
    assert.throws(() => snapshot(dir), /unknown or replaced/);
    assert.throws(() => cleanupOwned(dir), /unknown or replaced/);
    assert.equal(fs.readFileSync(keep, 'utf8'), 'replacement');
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep');
  } finally {
    assert.deepEqual(identity(keep), created);
    assert.deepEqual(identity(original), owned.get(dir).get(keep));
    fs.unlinkSync(keep);
    fs.renameSync(original, keep);
  }
});
