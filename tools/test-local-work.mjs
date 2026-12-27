import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createInstallation, serviceFor } from '../hub/local-work.cjs';
import { executorSelector, patchLocalWork } from '../patch/owl-local-work.mjs';

function profile(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cxp-work-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const items = new Map();
  const app = name => {
    const userDataPath = path.join(root, name);
    mkdirSync(userDataPath, { recursive: true });
    return { userDataPath, resourcesPath: path.join(root, 'Resources') };
  };
  const helper = async (file, [op, flag, service], input) => {
    assert.equal(path.basename(file), 'codexpp-work-id');
    assert.equal(flag, '--service');
    assert.match(service, /^CodexPP Local Work [a-f0-9]{64}$/);
    if (op === 'get') return items.has(service) ? { code: 0, stdout: items.get(service) } : { code: 44 };
    assert.equal(op, 'set');
    if (items.has(service)) return { code: 45 };
    items.set(service, input);
    return { code: 0 };
  };
  return { app, helper, items };
}

test('installation persists in its own Keychain item and concurrent first launches converge', async t => {
  const { app, helper, items } = profile(t);
  const a = app('one'), b = app('two');
  const first = createInstallation(a, helper);
  const values = await Promise.all([first.getId(), first.getId(), createInstallation(a, helper).getId()]);
  assert.equal(new Set(values).size, 1);
  assert.equal(await createInstallation(a, helper).getId(), values[0]);
  assert.notEqual(await createInstallation(b, helper).getId(), values[0]);
  assert.equal(items.size, 2);
  assert.deepEqual(readdirSync(a.userDataPath), []);
  assert.equal(first.canRegisterSeparately, false);
  assert.equal(first.displayName('Mac'), 'Mac (Codex++)');
  assert.ok(first.displayName('x'.repeat(89) + '💻').length <= 100);
});

test('Keychain errors are retryable and corrupt data never silently changes identity', async t => {
  const { app, helper, items } = profile(t);
  const options = app('one');
  let inaccessible = true;
  const store = createInstallation(options, (...args) => {
    if (inaccessible) throw Error('locked');
    return helper(...args);
  });
  await assert.rejects(store.getId(), /locked/);
  inaccessible = false;
  await store.getId();
  const [key] = items.keys();
  items.set(key, 'invalid');
  await assert.rejects(createInstallation(options, helper).getId(), /Invalid/);
  assert.equal(items.get(key), 'invalid');
});

test('real macOS helper keeps a disposable profile ID across instances', { skip: process.platform !== 'darwin' }, async t => {
  const { app } = profile(t);
  const options = app('temporary');
  const helper = path.join(options.resourcesPath, '..', 'MacOS', 'codexpp-work-id');
  mkdirSync(path.dirname(helper));
  const source = fileURLToPath(new URL('../install/mac/keychain.c', import.meta.url));
  execFileSync('clang', ['-O2', '-DCODEXPP_WORK_ID', '-framework', 'Security',
    '-framework', 'CoreFoundation', source, '-o', helper]);
  execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', '--options', 'runtime', helper]);
  const service = await serviceFor(options.userDataPath);
  try {
    const first = await createInstallation(options).getId();
    assert.ok(first === await createInstallation(options).getId());
  } finally {
    execFileSync(helper, ['delete', '--service', service]);
  }
});

function fixture(t) {
  const { app } = profile(t);
  const options = app('one');
  const principal = { accountId: 'owner', userId: 'user' };
  const payload = {
    exp: Math.floor(Date.now() / 1000) + 60,
    'https://api.openai.com/auth': { chatgpt_account_id: 'owner', user_id: 'user' },
  };
  const token = 'dummy.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.fixture';
  const registration = new AbortController();
  const session = { signal: new AbortController().signal, token };
  const owner = {
    browserAccessAuth: { signal: registration.signal }, authenticatedPrincipal: principal,
    options: { appServerClient: { getBackendRequestAuth: async () => session } },
    enabled: true, disposed: false, lifetime: new AbortController(),
  };
  const store = createInstallation(options, async (file, args) => {
    assert.equal(file, '/usr/bin/codesign');
    assert.ok(args[2].includes('2DC432GLL2'));
    assert.equal(args.at(-1), path.join(options.resourcesPath, 'codex-cli', 'CodexCLI.app'));
    return {code: 0};
  });
  const config = {
    args: ['custom', '-c', 'sandbox_mode="read-only"', 'exec-server', '--concurrent-requests', '32',
      '--remote', 'https://codex-cloud-environments.chatgpt.com/api', '--environment-id', randomUUID()],
    env: { CODEX_EXEC_SERVER_EXIT_ON_STDIN_CLOSE: 'true' }, streamStdin: true,
  };
  return { store, options, session, owner, registration, config };
}

test('the verified bundled CLI receives only the registering identity on stdin, preserving the sandbox', async t => {
  const { store, session, owner, config, options } = fixture(t);
  const launch = await store.prepareExecutor(owner);
  let input;
  const child = { async writeStdin(data) { input = data.toString(); } };
  const output = launch(opts => {
    assert.ok(!JSON.stringify(opts).includes(session.token));
    assert.deepEqual(opts.args.slice(1, -3), config.args.slice(1));
    assert.deepEqual(opts.args.slice(-3), ['--chatgpt-token-stdin', '--chatgpt-account-id', 'owner']);
    assert.equal(opts.args[0], path.join(options.resourcesPath, 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'));
    return child;
  }, config);
  assert.equal(output, child);
  assert.ok(input === session.token + '\n');
});

test('rejects changed account, user, revoked grants, custom registry and closed pipe before spawning', async t => {
  for (const change of [
    f => f.owner.authenticatedPrincipal.accountId = 'different',
    f => f.owner.authenticatedPrincipal.userId = 'different',
    f => f.owner.lifetime.abort(),
    f => f.owner.enabled = false,
    f => f.owner.disposed = true,
    f => f.registration.abort(),
    f => f.session.signal = AbortSignal.abort(),
    f => f.config.args[f.config.args.length - 3] = 'https://example.invalid',
    f => f.config.streamStdin = false,
    f => f.session.token = '',
  ]) {
    const f = fixture(t);
    const launch = await f.store.prepareExecutor(f.owner);
    change(f);
    let spawned = false;
    assert.throws(() => launch(() => { spawned = true; }, f.config));
    assert.equal(spawned, false);
  }
});

test('an unsigned CLI cannot receive credentials and a broken pipe stops the child', async t => {
  const { options, owner, store, config } = fixture(t);
  const bad = createInstallation(options, async () => ({ code: 1 }));
  await assert.rejects(bad.prepareExecutor(owner), /Unverified/);
  let killed = false;
  (await store.prepareExecutor(owner))(() => ({
    async writeStdin() { throw Error('EPIPE'); },
    kill() { killed = true; },
  }), config);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(killed, true);
});

const bundle = `class Service {
  constructor(opts) { this.installation = new OldStorage(opts); }
  postExecutorRegistration() { return { displayName: "Mac", installation_id: "id" }; }
  async startOnce() {
    try {
      const id = await this.registerExecutor();
      if (this.lifetime.signal.aborted) return;
      this.child = spawn({ args: ['exec-server','--environment-id',id], streamStdin:true });
    } catch (e) { throw new Error("${executorSelector}", {cause:e}); }
  }
}`;

test('Mac patch preserves authorization order, replaces only the intended sites and refuses ambiguous input', async () => {
  const code = patchLocalWork(bundle);
  assert.equal(patchLocalWork(code), code);
  assert.throws(() => patchLocalWork(bundle + bundle.replace('class Service', 'class Second')), /got 2/);
  assert.throws(() => patchLocalWork(bundle.replace('exec-server', 'other')), /spawn/);
  const events = [];
  const module = { createInstallation: () => ({
    displayName: name => name + ' (Codex++)',
    prepareExecutor: () => { events.push('prepare'); return (fn, config) => fn(config); },
  }) };
  const Service = new Function('require', 'process', 'spawn', code + ';return Service')(
    name => name === 'node:path' ? path : module, { resourcesPath: 'Resources' }, () => events.push('spawn'));
  const client = new Service({});
  client.lifetime = new AbortController();
  client.registerExecutor = async () => { events.push('register'); return 'id'; };
  await client.startOnce();
  assert.deepEqual(events, ['register', 'prepare', 'spawn']);
  assert.equal(client.postExecutorRegistration().displayName, 'Mac (Codex++)');
  client.registerExecutor = async () => { throw Error('denied'); };
  await assert.rejects(client.startOnce());
  assert.equal(events.length, 3);
});
