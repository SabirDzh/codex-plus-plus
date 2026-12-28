import fs from 'node:fs';
import sqlite from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveInstalledCodexBinary, resolveInstalledAsar, resolveDiagnosticDatabase,
} from './installed-paths.mjs';
import { runDiagnosticCli } from './live-log-errors.mjs';

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const marker = 'SYNTHETIC_PRIVATE_FIXTURE_VALUE';
// These are input strings only. The test never creates or selects a database.
const selected = path.join(toolsDir, marker);
const disabled = { error: 'DIAGNOSTICS_DISABLED_SOURCE_ONLY' };
const codexName = process.platform === 'win32' ? 'codex.exe' : 'codex';
const resolvers = [
  [resolveInstalledCodexBinary, 'CODEX_BIN'],
  [resolveInstalledAsar, 'CODEXPP_ASAR'],
  [resolveDiagnosticDatabase, 'LOG_DATABASE'],
];

// Guard both default and named built-in exports. A refusal must happen before
// any filesystem lookup, SQLite constructor or operating-system I/O error.
function withoutFileOrDatabaseAccess(action) {
  const installed = [];
  let calls = 0;
  const blocked = () => { calls++; throw Error('synthetic I/O guard'); };
  blocked.native = blocked;
  function replace(object, name) {
    if (typeof object[name] !== 'function') return;
    installed.push([object, name, object[name]]);
    object[name] = blocked;
  }
  try {
    for (const name of [
      'access', 'accessSync', 'existsSync', 'stat', 'statSync', 'lstat', 'lstatSync',
      'realpath', 'realpathSync', 'open', 'openSync', 'readFile', 'readFileSync',
      'readdir', 'readdirSync', 'readlink', 'readlinkSync', 'createReadStream',
      'writeFile', 'writeFileSync', 'mkdir', 'mkdirSync', 'copyFile', 'copyFileSync',
      'unlink', 'unlinkSync', 'rm', 'rmSync', 'rename', 'renameSync',
    ]) replace(fs, name);
    for (const name of [
      'access', 'stat', 'lstat', 'realpath', 'open', 'readFile', 'readdir', 'readlink',
      'writeFile', 'mkdir', 'copyFile', 'unlink', 'rm', 'rename',
    ]) replace(fs.promises, name);
    replace(sqlite, 'DatabaseSync');
    syncBuiltinESMExports();
    action();
  } finally {
    for (const [object, name, original] of installed.reverse()) object[name] = original;
    syncBuiltinESMExports();
  }
  assert.equal(calls, 0, 'disabled source-only functions must not access filesystem or SQLite');
}

function refuseResolver(resolve, setting, candidate) {
  assert.throws(() => resolve(candidate), {
    message: setting + ': path access disabled in the source-safety candidate.',
  });
}

function refuseDiagnostic(args, scope) {
  let status;
  const output = [], errors = [];
  const original = { log: console.log, error: console.error };
  try {
    console.log = (...parts) => output.push(parts);
    console.error = (...parts) => errors.push(parts);
    withoutFileOrDatabaseAccess(() => { status = runDiagnosticCli(args, scope); });
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
  assert.equal(status, 1);
  assert.deepEqual(output, []);
  assert.deepEqual(errors, [[JSON.stringify(disabled)]]);
}

function childEnvironment(extra = {}) {
  const env = {};
  // Do not inherit credentials, profile paths, NODE_OPTIONS or proxy settings.
  for (const key of ['SystemRoot', 'WINDIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

function rawCli(script, ...args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(toolsDir, script), ...args], {
    cwd: toolsDir, encoding: 'utf8', windowsHide: true, timeout: 10000, env: childEnvironment(),
  });
}

function assertCliRefusal(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), disabled);
  assert.doesNotMatch(result.stderr, new RegExp(marker));
}

test('selected regular engine path is unavailable before any lookup', () => {
  withoutFileOrDatabaseAccess(() => refuseResolver(resolveInstalledCodexBinary, 'CODEX_BIN', path.join(selected, codexName)));
});

test('selected archive path is unavailable before any lookup', () => {
  withoutFileOrDatabaseAccess(() => refuseResolver(resolveInstalledAsar, 'CODEXPP_ASAR', path.join(selected, 'app.asar')));
});

test('every previously accepted database extension is unavailable before any lookup', () => {
  withoutFileOrDatabaseAccess(() => {
    for (const suffix of ['.sqlite','.sqlite3','.db']) refuseResolver(resolveDiagnosticDatabase, 'LOG_DATABASE', selected + suffix);
  });
});

test('missing overrides cannot fall back to guessed installed products', () => {
  withoutFileOrDatabaseAccess(() => {
    for (const [resolve, setting] of resolvers) {
      refuseResolver(resolve, setting, undefined);
      refuseResolver(resolve, setting, '');
    }
  });
});

test('inherited synthetic override variables cannot select real-product paths', () => {
  const url = pathToFileURL(path.join(toolsDir, 'installed-paths.mjs')).href;
  const source = 'const m=await import(' + JSON.stringify(url) + '); for(const resolve of [m.resolveInstalledCodexBinary,m.resolveInstalledAsar]) {try {resolve(); console.log("accepted");} catch(e){console.log(e.message)}}';
  const result = spawnSync(process.execPath, ['--input-type=module','--eval',source], {
    cwd: toolsDir, encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: childEnvironment({ CODEX_BIN: path.join(selected,codexName), CODEXPP_ASAR: path.join(selected,'app.asar') }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr,'');
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    'CODEX_BIN: path access disabled in the source-safety candidate.',
    'CODEXPP_ASAR: path access disabled in the source-safety candidate.',
  ]);
});

test('relative, ambiguous, control-character, device and alternate-stream paths are refused', () => {
  withoutFileOrDatabaseAccess(() => {
    for (const candidate of ['relative.db','../other.db',selected + '/./x.db',selected + '/../x.db',
      selected + '\u0001.db','C:\\NUL.sqlite','C:\\COM1\\x.db','C:\\stream.db:alternate']) {
      for (const [resolve, setting] of resolvers) refuseResolver(resolve,setting,candidate);
    }
  });
});

test('UNC, device namespace and possible mapped-drive paths are refused before contacting a filesystem', () => {
  withoutFileOrDatabaseAccess(() => {
    // Strings are intentionally never resolved or passed to the OS.
    for (const candidate of ['\\\\synthetic.invalid\\share\\fixture.db','\\\\?\\C:\\fixture.db',
      '\\\\.\\C:\\fixture.db','Z:\\synthetic\\fixture.db']) {
      for (const [resolve, setting] of resolvers) refuseResolver(resolve,setting,candidate);
    }
  });
});

test('link-shaped, short-alias and Unicode path inputs do not trigger identity lookup', () => {
  withoutFileOrDatabaseAccess(() => {
    for (const candidate of [path.join(selected,'junction','fixture.db'),
      path.join(selected,'FIXTUR~1.DB'),path.join(selected,'\u212A.db')]) {
      for (const [resolve, setting] of resolvers) refuseResolver(resolve,setting,candidate);
    }
  });
});

test('path object cannot trigger user-defined conversion or disclose a private value', () => {
  const poison = new Proxy({}, { get(){ throw Error(marker); } });
  withoutFileOrDatabaseAccess(() => {
    for (const [resolve,setting] of resolvers) refuseResolver(resolve,setting,poison);
  });
});

test('caller assertion of an offline copy never enables any former aggregation scope', () => {
  for (const scope of [undefined,'all','errors','warnings','sandbox']) {
    refuseDiagnostic(scope === undefined ? ['--offline-snapshot',selected + '.db'] :
      ['--offline-snapshot',selected + '.db',scope]);
  }
});

test('fixed setup scope remains unavailable even with explicit offline assertion', () => {
  refuseDiagnostic(['--offline-snapshot',selected + '.db'],'sandbox');
});

test('legacy positional database selection cannot activate diagnostics', () => {
  refuseDiagnostic([selected + '.db']);
  refuseDiagnostic([selected + '.db'],'sandbox');
});

test('malformed or absent arguments produce a fixed refusal instead of evaluating input', () => {
  for (const input of [undefined,null,{},[],true,42,'--offline-snapshot',[null],
    ['--offline-snapshot',null],['--offline-snapshot']]) refuseDiagnostic(input);
});

test('invalid arbitrary query and scope cannot disclose an input marker', () => {
  refuseDiagnostic(['--offline-snapshot',selected + '.db','%' + marker + '%']);
  refuseDiagnostic(['--offline-snapshot',selected + '.db'],marker);
});

test('diagnostic argument and scope objects cannot execute custom property access', () => {
  const poison = new Proxy({}, { get(){ throw Error(marker); }, ownKeys(){ throw Error(marker); } });
  refuseDiagnostic(poison,poison);
});

test('active, journal, WAL and SHM shaped input names are refused with or without assertion', () => {
  for (const suffix of ['active-memory.db','active-wal.db','fixture.db-journal','fixture.db-wal','fixture.db-shm']) {
    const file = path.join(selected,suffix);
    refuseDiagnostic(['--offline-snapshot',file]);
    refuseDiagnostic([file]);
  }
});

test('diagnostic CLI refuses an offline assertion with a private path marker', () => {
  assertCliRefusal(rawCli('live-log-errors.mjs','--offline-snapshot',selected + '.db'));
});

test('setup-probe CLI refuses the same offline assertion without targeting SQLite', () => {
  assertCliRefusal(rawCli('probe-windows-setup.mjs','--offline-snapshot',selected + '.db'));
});

test('both CLI entrypoints refuse old positional and no-argument invocations', () => {
  for (const script of ['live-log-errors.mjs','probe-windows-setup.mjs']) {
    assertCliRefusal(rawCli(script,selected + '.db'));
    assertCliRefusal(rawCli(script));
  }
});

test('CLI argument additions and old scope selectors never enable a diagnostic action', () => {
  for (const scope of ['all','errors','warnings','sandbox',marker]) {
    assertCliRefusal(rawCli('live-log-errors.mjs','--offline-snapshot',selected + '.db',scope));
  }
  assertCliRefusal(rawCli('probe-windows-setup.mjs','--offline-snapshot',selected + '.db',marker));
});

test('importing either CLI module is silent and does not execute its entrypoint', () => {
  const urls = ['live-log-errors.mjs','probe-windows-setup.mjs'].map(script =>
    pathToFileURL(path.join(toolsDir, script)).href);
  const source = 'for(const url of ' + JSON.stringify(urls) + '){await import(url)}';
  const result = spawnSync(process.execPath, ['--input-type=module','--eval',source], {
    cwd: toolsDir, encoding: 'utf8', windowsHide: true, timeout: 10000, env: childEnvironment(),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});
