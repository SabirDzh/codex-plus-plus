const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tokens = require('../hub/tokens.cjs');
const store = require('../hub/store.cjs');
const native = require('../hub/native.cjs');
const routing = require('../hub/routing.cjs');
const { writePrivateJSON } = require('../hub/private-json.cjs');
const { restrict } = require('../hub/trusted-ipc.cjs');

function jwt(owner = 'alpha', user = 'first', epoch = 0, exp) {
  const auth = { chatgpt_account_id: owner, user_id: user };
  const body = JSON.stringify({ 'https://api.openai.com/auth': auth, epoch, exp });
  return 'fixture.' + Buffer.from(body).toString('base64url') + '.fixture';
}
const account = (owner = 'alpha', generation = 0) => ({
  id: 'a', accountId: owner, accessToken: jwt(owner, 'first', generation),
  refreshToken: 'fixture-' + generation, expiresAt: 0,
});
const reply = token => ({ ok: true, json: async () => ({ access_token: token, refresh_token: 'fixture-next' }) });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cxp-guards-'));
  process.env.USER_DATA_DIR = root;
  process.env.CODEX_HOME = path.join(root, 'native');
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  store.write({ version: 1, activeAccountId: 'a', accounts: [account()] });
  const waiting = [];
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    assert.equal(url, 'https://auth.openai.com/oauth/token');
    assert.equal(opts.redirect, 'error');
    assert.ok(opts.signal instanceof AbortSignal);
    return new Promise(resolve => waiting.push(value => resolve(reply(value))));
  });
  return waiting;
}

test('one refresh per session and no fallback when the host requests another account', async t => {
  const queue = fixture(t);
  assert.equal(await tokens.tokenForHost('local', { previousAccountId: 'other' }), null);
  const list = [tokens.credentialsFor('a'), tokens.credentialsFor('a'), tokens.tokenForHost('local', { previousAccountId: 'alpha' })];
  assert.equal(queue.length, 1);
  queue[0](jwt());
  for (const value of await Promise.all(list)) assert.equal(value.chatgptAccountId, 'alpha');
  assert.equal(JSON.stringify(store.publicView()).includes('fixture-'), false);
});

test('an older response cannot clobber fresh credentials or clear the newer refresh', async t => {
  const queue = fixture(t);
  const old = tokens.credentialsFor('a');
  store.upsertAccount(account('alpha', 2));
  const fresh = tokens.credentialsFor('a');
  assert.equal(queue.length, 2);
  queue[0](jwt());
  assert.equal(await old, null);
  assert.equal(store.findAccount('a').refreshToken === account('alpha', 2).refreshToken, true);
  const joined = tokens.credentialsFor('a');
  assert.equal(queue.length, 2);
  queue[1](jwt('alpha', 'first', 3));
  assert.equal((await joined).accessToken === (await fresh).accessToken, true);
});

test('a changed active account during refresh cannot receive credentials of the previous one', async t => {
  const queue = fixture(t);
  const pending = tokens.tokenForHost('local', {});
  store.upsertAccount({ ...account('beta'), id: 'b' });
  store.setActive('b');
  queue[0](jwt());
  assert.equal(await pending, null);
});

test('expired, malformed or mismatched login responses cannot replace a different user', async t => {
  const queue = fixture(t);
  const expired = tokens.credentialsFor('a');
  queue.shift()(jwt('alpha', 'first', 1, 1));
  await assert.rejects(expired, /expired/i);
  for (const token of ['malformed', jwt('beta'), jwt('alpha', 'another')]) {
    const pending = tokens.credentialsFor('a');
    queue.shift()(token);
    await assert.rejects(pending, /identity changed/);
    assert.equal(store.findAccount('a').accessToken === jwt(), true);
  }
  store.updateAccount('a', { accessToken: jwt('beta'), expiresAt: Date.now() + 300000 });
  await assert.rejects(tokens.credentialsFor('a'), /identity changed/);
  assert.equal(queue.length, 0);
});

test('reset credits do not leak across identities sharing one local slot', async t => {
  fixture(t);
  const resets = require('../hub/resets.cjs');
  t.mock.method(tokens, 'accessTokenFor', async () => 'fixture');
  let count = 0;
  const fetchImpl = async (_, options) => {
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => ({ available_count: ++count }) };
  };
  assert.equal((await resets.creditsFor('a', { fetchImpl })).available_count, 1);
  assert.equal((await resets.creditsFor('a', { fetchImpl })).available_count, 1);
  store.upsertAccount(account('beta'));
  assert.equal((await resets.creditsFor('a', { fetchImpl })).available_count, 2);
});

test('native sign-in changing during refresh preserves the new login', async t => {
  const queue = fixture(t);
  const signIn = who => writePrivateJSON(native.authPath(), { tokens: { access_token: jwt(who), refresh_token: 'fixture' } });
  signIn('beta');
  const pending = tokens.credentialsFor('native');
  signIn('gamma');
  queue[0](jwt('beta'));
  assert.equal(await pending, null);
  assert.equal(native.read().accountId, 'gamma');
});

test('unreadable routing settings are preserved and do not enable the pool', t => {
  fixture(t);
  for (const bad of ['{', '[]', '{"autoRoute":"false"}', '{"manualPins":{"thread":0}}']) {
    fs.writeFileSync(routing.storePath(), bad);
    assert.equal(routing.read().autoRoute, false);
    assert.throws(() => routing.setAutoRoute(true));
    assert.equal(fs.readFileSync(routing.storePath(), 'utf8'), bad);
  }
});

test('old history is never promoted, and an accepted turn cannot overwrite a manual pin', t => {
  fixture(t);
  routing.write({ threadOwner: { thread: 'b' } });
  assert.deepEqual(routing.read().manualPins, {});
  routing.learnThreadOwner('thread', 'b', false, 'owner');
  routing.learnThreadOwner('thread', 'a', true);
  assert.equal(routing.read().manualPins.thread, 'b');
  assert.equal(routing.read().pinIdentities.thread, 'owner');
  routing.forgetThreadOwner('thread');
  assert.deepEqual(routing.read().pinIdentities, {});
  assert.throws(() => routing.learnThreadOwner('__proto__', 'a'));
});

test('private JSON writes ignore stale temporary files and reject symlinks', t => {
  fixture(t);
  const target = store.storePath();
  const stale = target + '.tmp';
  fs.writeFileSync(stale, 'original');
  store.setActive('a');
  assert.equal(fs.readFileSync(stale, 'utf8'), 'original');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    fs.symlinkSync(stale, target + '.link');
    assert.throws(() => writePrivateJSON(target + '.link', {}));
    assert.equal(fs.readFileSync(stale, 'utf8'), 'original');
  }
});

test('IPC denies foreign windows, subframes and detached frames before calling handlers', async () => {
  let call, sync, count = 0;
  const ipc = restrict({ handle: (_, f) => { call = f; }, on: (_, f) => { sync = f; } });
  ipc.handle('select', () => ++count);
  ipc.on('view', e => { e.returnValue = ++count; });
  const local = { url: 'app://-/index.html' };
  for (const url of ['https://example.test/', 'app://other/', 'app://-.example.test/', 'app://-@other/']) {
    const frame = { url };
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    await assert.rejects(call(event), /origin/);
    sync(event);
    assert.equal(event.returnValue, null);
  }
  for (const frame of [null, { ...local }])
    await assert.rejects(call({ sender: { mainFrame: local }, senderFrame: frame }), /origin/);
  assert.equal(await call({ sender: { mainFrame: local }, senderFrame: local }), 1);
});
