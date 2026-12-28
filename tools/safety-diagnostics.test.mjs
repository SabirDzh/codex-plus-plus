import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveInstalledCodexBinary, resolveInstalledAsar } from './installed-paths.mjs';

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const codexName = process.platform === 'win32' ? 'codex.exe' : 'codex';
const marker = 'SYNTHETIC_PRIVATE_FIXTURE_VALUE';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(toolsDir, '.safety-diagnostics-test-'));
  t.after(() => {
    assert.equal(path.dirname(root), toolsDir);
    assert.match(path.basename(root), /^\.safety-diagnostics-test-/);
    assert.equal(fs.realpathSync(root), fs.realpathSync(toolsDir) + path.sep + path.basename(root));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function childEnvironment(extra = {}) {
  const env = {};
  // Do not pass user-specific tool configuration or authentication variables
  // to the synthetic child processes.
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

function cli(script, ...args) {
  return spawnSync(process.execPath, [path.join(toolsDir, script), ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 10000, env: childEnvironment(),
  });
}

function logs(t, { target = true } = {}) {
  const root = fixture(t);
  const file = path.join(root, 'fixture.sqlite');
  const db = new DatabaseSync(file);
  try {
    if (target) {
      db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY, ts TEXT, level TEXT, target TEXT, feedback_log_body TEXT)');
      const insert = db.prepare('INSERT INTO logs(ts, level, target, feedback_log_body) VALUES(?, ?, ?, ?)');
      insert.run(marker, 'ERROR', 'agent.sandbox.setup', marker);
      insert.run(marker, 'WARN', 'agent.other', marker + ' sandbox setup');
      insert.run(marker, marker, marker, marker);
    } else {
      db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY, level TEXT, message TEXT)');
      db.prepare('INSERT INTO logs(level, message) VALUES(?, ?)').run('INFO', marker);
    }
    db.exec('CREATE TABLE SYNTHETIC_PRIVATE_FIXTURE_VALUE(other TEXT)');
  } finally {
    db.close();
  }
  return file;
}

test('explicit regular engine and archive paths work without looking at installed products', t => {
  const root = fixture(t);
  const binary = path.join(root, codexName);
  const asar = path.join(root, 'app.asar');
  fs.writeFileSync(binary, 'fixture only');
  fs.writeFileSync(asar, 'fixture only');
  assert.equal(resolveInstalledCodexBinary(binary), fs.realpathSync(binary));
  assert.equal(resolveInstalledAsar(asar), fs.realpathSync(asar));
});

test('path resolver rejects directory, wrong name, relative path and missing file', t => {
  const root = fixture(t);
  const dir = path.join(root, codexName);
  fs.mkdirSync(dir);
  assert.throws(() => resolveInstalledCodexBinary(dir), /regular file/i);
  const wrong = path.join(root, 'different-file');
  fs.writeFileSync(wrong, 'fixture only');
  assert.throws(() => resolveInstalledAsar(wrong), /app\.asar/i);
  assert.throws(() => resolveInstalledCodexBinary(codexName), /absolute/i);
  assert.throws(() => resolveInstalledAsar(path.join(root, 'app.asar')), /regular file/i);
});

test('no guessed installation or derived ASAR path when explicit selection is absent', t => {
  const root = fixture(t);
  const install = path.join(root, 'Programs', 'CodexPP', 'resources');
  fs.mkdirSync(install, { recursive: true });
  const binary = path.join(install, codexName);
  fs.writeFileSync(binary, 'fixture only');
  fs.writeFileSync(path.join(install, 'app.asar'), 'fixture only');
  const moduleURL = pathToFileURL(path.join(toolsDir, 'installed-paths.mjs')).href;
  const source = 'import {resolveInstalledCodexBinary as b,resolveInstalledAsar as a} from '
    + JSON.stringify(moduleURL)
    + '; for(const resolve of [b,a]) { try { resolve(); console.log("accepted"); } catch(e){console.log(e.message)} }';
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: install, encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: childEnvironment({ LOCALAPPDATA: root, CODEX_BIN: '', CODEXPP_ASAR: '' }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /accepted/);
  assert.match(result.stdout, /CODEX_BIN.+explicit absolute path/i);
  assert.match(result.stdout, /CODEXPP_ASAR.+explicit absolute path/i);

  const onlyBinary = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: install, encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: childEnvironment({ LOCALAPPDATA: root, CODEX_BIN: binary, CODEXPP_ASAR: '' }),
  });
  assert.equal(onlyBinary.status, 0, onlyBinary.stderr);
  assert.match(onlyBinary.stdout, /^accepted[\r\n]/);
  assert.match(onlyBinary.stdout, /CODEXPP_ASAR.+explicit absolute path/i);
  assert.equal((onlyBinary.stdout.match(/accepted/g) || []).length, 1);
});

test('live log summary output is a fixed level aggregate, not schema, body, target or timestamps', t => {
  const file = logs(t);
  const result = cli('live-log-errors.mjs', file);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(marker));
  const summary = JSON.parse(result.stdout);
  assert.deepEqual(summary, {
    schema: 1, kind: 'log-levels', scope: 'all',
    counts: { error: 1, warning: 1, info: 0, debug: 0, trace: 0, other: 1 }, total: 3,
  });
  const errors = cli('live-log-errors.mjs', file, 'errors');
  assert.equal(errors.status, 0, errors.stderr);
  assert.deepEqual(JSON.parse(errors.stdout), {
    schema: 1, kind: 'log-levels', scope: 'errors',
    counts: { error: 1, warning: 0, info: 0, debug: 0, trace: 0, other: 0 }, total: 1,
  });
});

test('setup probe aggregates only the fixed sandbox target category, never messages or rows', t => {
  const file = logs(t);
  const result = cli('probe-windows-setup.mjs', file);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(marker));
  assert.deepEqual(JSON.parse(result.stdout), {
    schema: 1, kind: 'log-levels', scope: 'sandbox',
    counts: { error: 1, warning: 0, info: 0, debug: 0, trace: 0, other: 0 }, total: 1,
  });
});

test('legacy message schema can be summarized without reading arbitrary message text', t => {
  const file = logs(t, { target: false });
  const result = cli('live-log-errors.mjs', file);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(marker));
  assert.equal(JSON.parse(result.stdout).counts.info, 1);
  const setup = cli('probe-windows-setup.mjs', file);
  assert.notEqual(setup.status, 0);
  assert.deepEqual(JSON.parse(setup.stderr), { error: 'UNSUPPORTED_LOG_SCHEMA' });
});

test('arbitrary SQL LIKE filter and invalid database arguments are rejected with fixed errors', t => {
  const file = logs(t);
  const unsafe = cli('live-log-errors.mjs', file, '%' + marker + '%');
  assert.notEqual(unsafe.status, 0);
  assert.equal(unsafe.stdout, '');
  assert.doesNotMatch(unsafe.stderr, new RegExp(marker));
  assert.deepEqual(JSON.parse(unsafe.stderr), { error: 'INVALID_ARGUMENT' });

  const wrong = path.join(path.dirname(file), marker + '.txt');
  fs.writeFileSync(wrong, marker);
  const invalid = cli('probe-windows-setup.mjs', wrong);
  assert.notEqual(invalid.status, 0);
  assert.equal(invalid.stdout, '');
  assert.deepEqual(JSON.parse(invalid.stderr), { error: 'INVALID_ARGUMENT' });

  const malformed = path.join(path.dirname(file), marker + '.sqlite');
  fs.writeFileSync(malformed, marker);
  const fail = cli('live-log-errors.mjs', malformed);
  assert.notEqual(fail.status, 0);
  assert.equal(fail.stdout, '');
  assert.deepEqual(JSON.parse(fail.stderr), { error: 'DATABASE_READ_FAILED' });
});
test('symbolic directory aliases cannot silently select another installation', t => {
  const root = fixture(t);
  const selected = path.join(root, 'selected');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(selected);
  const binary = path.join(selected, codexName);
  fs.writeFileSync(binary, 'fixture only');
  try {
    fs.symlinkSync(selected, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'ENOSYS') {
      t.skip('platform does not permit creating a synthetic directory alias');
      return;
    }
    throw err;
  }
  assert.throws(() => resolveInstalledCodexBinary(path.join(alias, codexName)), /explicit absolute path to a regular file/i);
});

test('diagnostic rejects a logs view and an empty/unrelated database rather than interpreting arbitrary schemas', t => {
  const root = fixture(t);
  const viewDB = path.join(root, 'view.sqlite');
  const view = new DatabaseSync(viewDB);
  view.exec("CREATE VIEW logs AS SELECT 'ERROR' AS level, 'sandbox' AS target");
  view.close();
  const emptyDB = path.join(root, 'empty.sqlite');
  new DatabaseSync(emptyDB).close();
  for (const candidate of [viewDB, emptyDB]) {
    const result = cli('live-log-errors.mjs', candidate);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { error: 'UNSUPPORTED_LOG_SCHEMA' });
  }
});

test('diagnostics read the fixture without changing the database', t => {
  const file = logs(t);
  const before = fs.readFileSync(file);
  const result = cli('live-log-errors.mjs', file, 'warnings');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    schema: 1, kind: 'log-levels', scope: 'warnings',
    counts: { error: 0, warning: 1, info: 0, debug: 0, trace: 0, other: 0 }, total: 1,
  });
  assert.equal(cli('probe-windows-setup.mjs', file).status, 0);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('ambiguous path components and device-like names are refused before any filesystem lookup', t => {
  const root = fixture(t);
  const sep = path.sep;
  const cases = [
    root + sep + '.' + sep + codexName,
    root + sep + 'ignored' + sep + '..' + sep + codexName,
    root + sep + sep + codexName,
    root + sep + codexName + sep,
    root + sep + 'control\u0001name' + sep + codexName,
  ];
  if (process.platform === 'win32') {
    for (const part of ['trailing.', 'trailing ', 'NUL.sqlite', 'COM\u00b9', 'CONIN$', 'stream:alias', 'wild?card', 'wild*card']) {
      cases.push(root + sep + part + sep + codexName);
    }
  }
  // No malformed device/stream/path is passed to the operating system, even
  // when testing a regression in the lexical preflight.
  const original = fs.lstatSync;
  const originalRealPath = fs.realpathSync;
  let attempted = 0;
  try {
    fs.lstatSync = fs.realpathSync = () => { attempted++; throw Error('fixture lookup guard'); };
    for (const candidate of cases) assert.throws(() => resolveInstalledCodexBinary(candidate), /explicit absolute path/);
  } finally {
    fs.lstatSync = original;
    fs.realpathSync = originalRealPath;
  }
  assert.equal(attempted, 0, 'unsafe lexical paths must fail before lookup');
});

test('hardlinked files cannot masquerade as independently selected files', t => {
  const root = fixture(t);
  const other = path.join(root, 'fixture-original');
  const disguised = path.join(root, 'app.asar');
  fs.writeFileSync(other, marker);
  try { fs.linkSync(other, disguised); }
  catch (error) {
    if (['EPERM', 'ENOSYS', 'EACCES', 'ENOTSUP'].includes(error.code)) { t.skip('hardlinks unavailable in fixture filesystem'); return; }
    throw error;
  }
  assert.throws(() => resolveInstalledAsar(disguised), /regular file/);
  assert.equal(fs.readFileSync(other, 'utf8'), marker);
});

test('importing the setup probe never invokes its CLI', () => {
  const moduleURL = pathToFileURL(path.join(toolsDir, 'probe-windows-setup.mjs')).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', 'await import(' + JSON.stringify(moduleURL) + ')'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000, env: childEnvironment(),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('rollback-mode database with any SQLite journal sidecar is refused without modifying fixtures', t => {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const file = logs(t);
    const sidecar = file + suffix;
    fs.writeFileSync(sidecar, marker);
    const before = fs.readFileSync(file);
    const result = cli('live-log-errors.mjs', file);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { error: 'DATABASE_NOT_SNAPSHOT' });
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.readFileSync(sidecar, 'utf8'), marker);
  }
});

test('a database in WAL mode is refused even after checkpoint and sidecar cleanup', t => {
  const file = logs(t);
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA journal_mode=WAL;'); }
  finally { db.close(); }
  const before = fs.readFileSync(file);
  assert.equal(before[18], 2);
  assert.equal(before[19], 2);
  for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(fs.existsSync(file + suffix), false);
  const result = cli('live-log-errors.mjs', file);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), { error: 'DATABASE_NOT_SNAPSHOT' });
  assert.deepEqual(fs.readFileSync(file), before);
  for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(fs.existsSync(file + suffix), false);
});

test('active synthetic WAL database is refused before touching the live journal files', t => {
  const root = fixture(t);
  const file = path.join(root, 'active.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE logs(level TEXT, target TEXT); INSERT INTO logs VALUES(\'ERROR\', \'sandbox\');');
    const suffixes = ['', '-wal', '-shm'];
    for (const suffix of suffixes) assert.equal(fs.existsSync(file + suffix), true);
    const before = suffixes.map(suffix => fs.readFileSync(file + suffix));
    const result = cli('probe-windows-setup.mjs', file);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { error: 'DATABASE_NOT_SNAPSHOT' });
    for (let i = 0; i < suffixes.length; i++) assert.deepEqual(fs.readFileSync(file + suffixes[i]), before[i]);
  } finally { db.close(); }
});
