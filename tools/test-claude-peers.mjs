import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const integration = path.join(root, 'integrations', 'claude-peers');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxp-peers-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('cxp-peers-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
function safetyFixture(t) {
  const dir = fs.mkdtempSync(path.join(root, '.safety-config-fixture-'));
  t.after(() => {
    const info = fs.lstatSync(dir);
    assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'fixture directory was replaced');
    const resolvedDir = fs.realpathSync(dir);
    assert.equal(path.dirname(resolvedDir), fs.realpathSync(root));
    assert.ok(path.basename(resolvedDir).startsWith('.safety-config-fixture-'));
    fs.rmSync(resolvedDir, { recursive: true, force: true });
  });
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

function snapshot(dir, relative = '') {
  const children = fs.readdirSync(path.join(dir, relative)).sort();
  const out = {};
  for (const name of children) {
    const child = path.join(relative, name);
    const file = path.join(dir, child);
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink()) {
      out[child] = { link: fs.readlinkSync(file) };
    } else if (info.isDirectory()) {
      out[child] = { directory: true };
      Object.assign(out, snapshot(dir, child));
    } else {
      out[child] = { size: info.size,
        sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
    }
  }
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
    fs.writeFileSync(config, original);
    const before = snapshot(dir);
    invokeSafetyInstaller(dir, ['--codex-home', dir], 'install');
    assert.deepEqual(snapshot(dir), before, 'registration must not mutate config or files');
    invokeSafetyInstaller(dir, ['--codex-home', dir, '--remove'], 'remove');
    assert.deepEqual(snapshot(dir), before, 'removal must not mutate config or files');
  }
});

test('installer safety does not remove unrelated or ambiguous TOML tables', t => {
  const dir = safetyFixture(t);
  fs.writeFileSync(path.join(dir, 'config.toml'),
    '[mcp_servers.claude_peers]\ncommand="manual-command"\n[ keep ]\nvalue=42\n');
  const before = snapshot(dir);
  invokeSafetyInstaller(dir, ['--codex-home', dir, '--remove'], 'remove');
  assert.deepEqual(snapshot(dir), before);
});

test('installer safety preserves an existing manually-owned integration and nested files', t => {
  const dir = safetyFixture(t);
  const ownedBySomeoneElse = path.join(dir, 'mcp', 'claude-peers');
  fs.mkdirSync(path.join(ownedBySomeoneElse, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.toml'),
    '[mcp_servers.claude_peers]\ncommand="manual-command"\n' +
    '[mcp_servers.claude_peers.env]\nNAME="example"\n[ keep ]\nvalue=42\n');
  fs.writeFileSync(path.join(ownedBySomeoneElse, 'server.mjs'), '// manually owned file\n');
  fs.writeFileSync(path.join(ownedBySomeoneElse, 'README.md'), 'custom notes\n');
  fs.writeFileSync(path.join(ownedBySomeoneElse, 'nested', 'sentinel.bin'), Buffer.from([0, 1, 2, 255]));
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
  fs.writeFileSync(path.join(dir, 'config.toml'), '# no automatic integration\n[keep]\nvalue=1\n');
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
  fs.writeFileSync(path.join(dir, 'config.toml'), '# synthetic keep\n');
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
  fs.writeFileSync(notDirectory, 'synthetic contents');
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
  fs.writeFileSync(path.join(dir, 'config.toml'), '# synthetic inaccessible file\n');
  const before = snapshot(dir);
  // Node grants access only to the installer script, never to the fixture.
  // This tests refusal without granting even read access to a pretend home.
  invokeSafetyInstaller(dir, ['--codex-home', dir], 'install', before, { restrictFiles: true });
  invokeSafetyInstaller(dir, ['--codex-home', dir, '--remove'], 'remove', before, { restrictFiles: true });
});


async function peer(t) {
  const dir = fixture(t);
  const sessions = path.join(dir, 'sessions');
  fs.mkdirSync(sessions);
  const child = spawn(process.execPath, [path.join(integration, 'server.mjs')], {
    env: { ...process.env, CLAUDE_SESSIONS_DIR: sessions, CLAUDE_PEERS_NAME: 'test-codex',
      CLAUDE_PEERS_REQUIRE_AUTH: '0', XDG_RUNTIME_DIR: dir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  let seq = 0, buffer = '', stderr = '';
  const pending = new Map();
  child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
  child.stdout.setEncoding('utf8').on('data', s => {
    buffer += s;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      pending.get(message.id)?.(message);
    }
  });
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 2000);
    await exit;
    clearTimeout(timer);
    assert.equal(fs.existsSync(path.join(sessions, `${child.pid}.json`)), false, stderr);
  });
  function rpc(method, params = {}) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timed out: ${method}; ${stderr}`)); }, 5000);
      pending.set(id, response => { clearTimeout(timer); pending.delete(id); resolve(response); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function call(name, args = {}) {
    const response = await rpc('tools/call', { name, arguments: args });
    assert.equal(response.result?.isError, undefined, JSON.stringify(response));
    return JSON.parse(response.result.content[0].text);
  }
  assert.equal((await rpc('initialize')).result.serverInfo.name, 'claude-peers');
  const address = await call('claude_peer_address');
  assert.equal(address.listening, true);
  return { dir, sessions, child, rpc, call, socket: address.address.slice(4) };
}

async function incoming(socket, frames, splitAt = null) {
  const conn = net.connect(socket);
  let replies = '';
  conn.on('data', s => { replies += s; });
  await once(conn, 'connect');
  const bytes = Buffer.from(frames.map(f => JSON.stringify(f)).join('\n') + '\n');
  if (splitAt !== null) {
    const index = bytes.indexOf(Buffer.from(splitAt)) + 1;
    conn.write(bytes.subarray(0, index));
    await delay(40);
    conn.write(bytes.subarray(index));
  } else conn.write(bytes);
  conn.end();
  await once(conn, 'close');
  assert.equal(replies, '', 'peer transport must not emit acknowledgements');
}
const frame = (sender, body) => ({ type: 'user', message: { role: 'user',
  content: `<cross-session-message from="uds:test-${sender}" from-name="${sender}">\n${body}\n</cross-session-message>` } });

test('filtered reads preserve other senders and their message order', async t => {
  const p = await peer(t);
  await incoming(p.socket, [frame('alpha', 'first'), frame('beta', 'second'), frame('alpha', 'third')]);
  assert.equal((await p.call('read_claude_messages', { from_name: 'beta' })).messages[0].body, 'second');
  const remaining = (await p.call('read_claude_messages', { from_name: 'ALPHA' })).messages;
  assert.deepEqual(remaining.map(m => m.body), ['first', 'third']);
  assert.ok(remaining.every(m => m.from === 'uds:test-alpha' && m.receivedAt > 0));
});

test('peer transport preserves UTF-8 split across socket chunks', async t => {
  const p = await peer(t);
  await incoming(p.socket, [frame('alpha', 'caf\u00e9')], '\u00e9');
  assert.equal((await p.call('read_claude_messages')).messages[0].body, 'caf\u00e9');
});

test('MCP exposes four tools and sends auth/user frames only to an isolated mock peer', async t => {
  const p = await peer(t);
  assert.equal((await p.rpc('tools/list')).result.tools.length, 4);
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\cxp-test-${randomUUID()}` : path.join(p.dir, 'target.sock');
  const frames = [];
  const server = net.createServer(conn => {
    conn.setEncoding('utf8');
    let buffer = '';
    conn.on('data', s => { buffer += s; });
    conn.on('end', () => {
      for (const line of buffer.split('\n').filter(Boolean)) frames.push(JSON.parse(line));
    });
    conn.on('error', () => {});
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const token = randomUUID();
  fs.writeFileSync(path.join(p.sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, name: 'mock', messagingSocketPath: socket, version: '2.1.0' }));
  fs.writeFileSync(path.join(p.sessions, `${process.pid}.test.key`), JSON.stringify({ peerToken: token }));
  const sessions = await p.call('list_claude_sessions', { only_addressable: true });
  assert.equal(sessions.count, 1);
  assert.equal(sessions.sessions[0].name, 'mock');
  assert.equal((await p.call('send_message_to_claude', { name: 'mock', message: 'test message' })).delivered, true);
  for (let i = 0; frames.length < 2 && i < 30; i++) await delay(20);
  assert.equal(frames[0].type, 'auth');
  assert.ok(frames[0].token === token, 'mock token must match without printing it');
  assert.equal(frames[1].message.role, 'user');
  assert.ok(frames[1].message.content.includes('test message'));
  assert.ok(frames[1].message.content.includes('SendMessage'));
  assert.equal((await p.call('read_claude_messages')).count, 0, 'probes do not create inbox messages');
});
