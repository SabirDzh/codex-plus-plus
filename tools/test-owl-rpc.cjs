const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const routing = require('../hub/routing.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));
const otherThread = '10000000-0000-0000-0000-000000000001';
const newThread = '10000000-0000-0000-0000-000000000002';

// Exercise both sides of the actual MessagePort bridge. No profile, network or Electron required.
function setup(signedIn = true) {
  const view = {
    accounts: ['native', 'other'].map((id, i) => ({
      id, accountId: id, planType: 'plus', windowMins: 10080, usedPercent: i ? 10 : 80,
    })),
    defaultAccountId: 'native', activeAccountId: 'native',
  };
  const owners = new Map([[otherThread, 'other']]);
  const state = { autoRoute: true, learnedIneligible: {}, poolAssigned: {}, manualPins: { [otherThread]: 'other' } };
  Object.defineProperty(state, 'threadOwner', { get: () => Object.fromEntries(owners) });
  const events = [];
  class Channel {
    constructor() {
      const a = this.port1 = new EventEmitter();
      const b = this.port2 = new EventEmitter();
      a.start = b.start = () => {};
      for (const [from, to] of [[a, b], [b, a]]) {
        from.postMessage = value => {
          const data = structuredClone(value);
          queueMicrotask(() => to.emit('message', { data }));
        };
      }
    }
  }
  let handle, notify, manager, generation = 0;
  const stubs = {
    './request-guard.cjs': require('../hub/request-guard.cjs'),
    electron: { MessageChannelMain: Channel, ipcMain: { handle: (_, fn) => { handle = fn; } } },
    './profile-menu-submenu.cjs': { install() {}, pauseChanged() {} },
    './paused-turns.cjs': {
      ...require('../hub/paused-turns.cjs'),
      bookmarks() {
        const rows = new Map();
        return {
          get: id => rows.get(id),
          save(thread, turn, kind, account) {
            rows.set(thread, { thread, turn, kind, key: turn, source: stubs['./paused-turns.cjs'].identity(account) });
            return true;
          },
          remove(id, key) { return rows.get(id)?.key === key && rows.delete(id); },
        };
      },
    },
    './accounts.cjs': { activate(id, options) {
      if (options.prepare) return { ok: true, credentials: { chatgptAccountId: id } };
      view.activeAccountId = id;
      if (!options.transient) view.defaultAccountId = id;
      return { ok: true, view };
    } },
    './store.cjs': {
      userDataDir: () => null,
      pauseRequests(account, signal) {
        account.requestPause = stubs['./request-guard.cjs'].next(account, signal);
        account.pause = stubs['./request-guard.cjs'].active(account);
      },
      accounts: () => view.accounts, publicView: () => view,
      findAccount: id => view.accounts.find(a => a.id === id),
    },
    './routing.cjs': {
      ...routing, read: () => state,
      ownerOf: id => owners.get(id) ?? null, learnThreadOwner: (id, account, pooled) => {
        state.poolAssigned[id] = pooled;
        owners.set(id, account);
      },
    },
    './usage.cjs': { refreshAll: async () => {} },
    './providers.cjs': { read: () => ({ routes: {} }) },
    './provider-gateway.cjs': {}, './tokens.cjs': {},
  };
  const context = {
    module: {}, require(name) { assert.ok(Object.hasOwn(stubs, name), name); return stubs[name]; },
    Set, setTimeout, clearTimeout, setImmediate, queueMicrotask, console, process: { platform: 'darwin' },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../hub/owl.cjs'), 'utf8'), context);
  const owl = context.module.exports;
  const host = owl.utility();
  owl.register();
  const child = new EventEmitter();
  child.postMessage = (_, [port]) => host.attachPort(port);
  owl.attach(child);
  host.connect({
    hostId: 'local', options: { transport: { kind: 'stdio' } }, isLocalAppServerConnection: () => true,
    async sendAppServerRequest(method, params) {
      if (method === 'account/read') return { account: signedIn ? { type: 'chatgpt' } : null };
      assert.equal(method, 'account/login/start');
      events.push('login:' + params.chatgptAccountId);
      // Owl retires the hosted manager and its direct renderer port on an account change.
      generation++;
      return { type: 'chatgptAuthTokens' };
    },
  });
  const engine = { async send(method, p) {
    events.push(method + ':' + view.activeAccountId);
    return { thread: { id: p.threadId ?? newThread } };
  } };
  function install() {
    const current = generation;
    const client = {
      async sendRequest(method, p) {
        if (generation !== current) throw Error('Hosted AppServerManager identity is not ready');
        return engine.send(method, p);
      },
      prewarmThreadStart(p) { return this.sendRequest('thread/start', p); },
    };
    manager = {
      hostId: 'local', requestClient: client, addNotificationCallback(_, cb) { notify = cb; },
      async startConversation(beforeFirstTurn) {
        const { thread } = await client.sendRequest('thread/start', {});
        await beforeFirstTurn();
        return client.sendRequest('turn/start', { threadId: thread.id });
      },
    };
    host.install(manager);
    return async (method, p = {}) => {
      try {
        return await client.sendRequest(method, p);
      } finally {
        if (generation !== current) throw Error('RPC session was shut down by disposing the main stub');
      }
    };
  }
  const mainFrame = { url: 'app://-/' };
  const sender = { mainFrame, isDestroyed: () => false, isFocused: () => true };
  const invoke = (op, id) => handle({ sender, senderFrame: mainFrame }, op, id);
  const end = (threadId, error) => notify({ method: 'turn/completed', params: { threadId, turn: { error } } });
  return { send: install(), install, events, owners, view, invoke, end, engine, manager, state,
    notify: n => notify(n), current: () => manager, signIn: () => { signedIn = true; },
    accounts: stubs['./accounts.cjs'], electron: stubs.electron, store: stubs['./store.cjs'], sender };
}

test('first send on a prewarmed thread keeps the live manager despite a higher-ranked account', async () => {
  const { send, events, owners } = setup();
  await send('turn/start', { threadId: newThread });
  assert.deepEqual(events, ['turn/start:native']);
  assert.equal(owners.get(newThread), 'native');
});

for (const mode of ['legacy', 'pool', 'disabled']) {
  test(mode + ' history never undoes a profile selection when a chat opens or sends', async () => {
    const { invoke, install, state, owners, events, view } = setup();
    owners.set(newThread, 'native');
    if (mode === 'pool') state.poolAssigned[newThread] = true;
    if (mode === 'disabled') state.autoRoute = false;
    await invoke('select', 'other');
    const send = install();
    await send('thread/resume', { threadId: newThread });
    await invoke('activate-thread', newThread);
    await invoke('activate-thread', newThread);
    await send('turn/start', { threadId: newThread });
    assert.deepEqual(events, ['login:other', 'thread/resume:other', 'turn/start:other']);
    assert.equal(view.activeAccountId, 'other');
    assert.equal(view.defaultAccountId, 'other');
  });
}

test('a pinned conversation never falls back to another identity on exhaustion', async () => {
  const { view, invoke, send, events } = setup();
  view.accounts[1].usedPercent = 100;
  assert.equal((await invoke('activate-thread', otherThread)).ok, false);
  await assert.rejects(send('turn/start', { threadId: otherThread }), /закрепл/i);
  await tick();
  assert.deepEqual(events, []);
});

test('focus and resume cannot perform a login even when the thread has an explicit pin', async () => {
  const { invoke, send, events } = setup();
  await invoke('focus-thread', otherThread);
  await send('thread/resume', { threadId: otherThread });
  await invoke('focus-thread', otherThread);
  await assert.rejects(send('turn/start', { threadId: otherThread }), /закрепл/i);
  await tick();
  assert.deepEqual(events, ['thread/resume:native']);
});

test('a replaced native slot or a replaced owner of a pinned thread blocks the turn', async () => {
  const { state, view, send, events } = setup();
  await tick();
  state.pinIdentities = { [otherThread]: 'former-owner' };
  await assert.rejects(send('turn/start', { threadId: otherThread }), /недоступна/i);
  view.accounts[0].accountId = 'replacement';
  await assert.rejects(send('turn/start', { threadId: newThread }), /изменились/i);
  assert.deepEqual(events, []);
});

test('navigating away cancels a login while credentials are still being prepared', async () => {
  const { accounts, invoke, events } = setup();
  const activate = accounts.activate;
  accounts.activate = async (id, opts) => {
    if (opts.prepare) await invoke('focus-thread', newThread);
    return activate(id, opts);
  };
  assert.equal((await invoke('activate-thread', otherThread)).ok, false);
  assert.deepEqual(events, []);
});

test('a damaged routing file cannot trigger an implicit pool selection', async () => {
  const { state, send, events } = setup();
  state.storageError = true;
  state.autoRoute = false;
  await assert.rejects(send('turn/start', { threadId: newThread }), /настройки/i);
  assert.deepEqual(events, []);
});

test('changing disk protection requires a native confirmation in the same focused window', async () => {
  const { electron, invoke, store, sender } = setup();
  const changes = [];
  store.setProtection = value => changes.push(value);
  electron.BrowserWindow = { fromWebContents: () => ({ isFocused: () => true }) };
  electron.dialog = { showMessageBox: async (_, opts) => ({ response: opts.cancelId }) };
  assert.equal(await invoke('protect-accounts', true), false);
  electron.dialog.showMessageBox = async () => ({ response: 1 });
  assert.equal(await invoke('protect-accounts', true), true);
  electron.dialog.showMessageBox = async () => {
    sender.mainFrame = { url: 'https://example.test/' };
    return { response: 1 };
  };
  await assert.rejects(invoke('protect-accounts', false), /changed/);
  assert.deepEqual(changes, [true]);
});

test('an unconfirmed login blocks delivery until an explicit, successful selection', async () => {
  const { accounts, invoke, install, events } = setup();
  const activate = accounts.activate;
  accounts.activate = (id, opts) => opts.commit ? { ok: false } : activate(id, opts);
  await assert.rejects(invoke('select', 'other'));
  await assert.rejects(install()('turn/start', { threadId: newThread }), /не подтверждена/i);
  accounts.activate = activate;
  await invoke('select', 'native');
  await install()('turn/start', { threadId: newThread });
  assert.deepEqual(events, ['login:other', 'login:native', 'turn/start:native']);
});

test('thread creation, resume and fork cannot invalidate their own RPC or overwrite a pin', async () => {
  const { send, events, owners } = setup();
  await send('thread/start');
  await send('thread/resume', { threadId: otherThread });
  await send('thread/fork', { threadId: otherThread });
  assert.deepEqual(events, ['thread/start:native', 'thread/resume:native', 'thread/fork:native']);
  assert.equal(owners.get(otherThread), 'other');
});

test('a late pin blocks delivery, then a separate account activation allows exactly one send', async () => {
  const { send, invoke, install, events, view } = setup();
  await assert.rejects(send('turn/start', { threadId: otherThread }), /подписк/i);
  assert.deepEqual(events, []);
  assert.equal((await invoke('activate-thread', otherThread)).ok, true);
  await install()('turn/start', { threadId: otherThread });
  assert.deepEqual(events, ['login:other', 'turn/start:other']);
  assert.equal(view.defaultAccountId, 'native');
});

test('a completed turn cannot switch the account just because rankings changed', async () => {
  const { send, end, events, owners } = setup();
  owners.set(newThread, 'native');
  await send('turn/start', { threadId: newThread });
  owners.delete(newThread);
  end(newThread);
  await tick();
  assert.deepEqual(events, ['turn/start:native']);
});

for (const autoRoute of [true, false]) {
  for (const status of [401, 403, 429, 503]) {
    test('server restriction ' + status + ' stops delivery without rotating or replaying, pool=' + autoRoute, async () => {
      const { send, state, view, events, end, invoke } = setup();
      state.autoRoute = autoRoute;
      await send('turn/start', { threadId: newThread });
      end(newThread, { status, retryAfter: 600, message: 'usage limit' });
      await tick();
      await invoke('focus-thread', otherThread);
      assert.equal((await invoke('pool-status')).available, 1);
      assert.ok(view.accounts[0].pause);
      if (status === 429) assert.ok(view.accounts[0].pause.until > Date.now() + 590000);
      await assert.rejects(send('turn/start', { threadId: newThread }), /запросы|ограничил|Сессия/);
      assert.deepEqual(events, ['turn/start:native']);
    });
  }
}

test('navigation and manual login cannot interrupt the gap before the first turn', async () => {
  const { manager, invoke, events } = setup();
  await manager.startConversation(async () => {
    assert.equal((await invoke('activate-thread', otherThread)).busy, true);
    await assert.rejects(invoke('select', 'other'), /account operation/);
  });
  assert.deepEqual(events, ['thread/start:native', 'turn/start:native']);
});

test('login is blocked while thread/resume is awaiting a server reply', async () => {
  const { engine, invoke, send } = setup();
  const reply = Promise.withResolvers();
  engine.send = () => reply.promise;
  const pending = send('thread/resume', { threadId: newThread });
  await tick();
  assert.equal((await invoke('activate-thread', otherThread)).busy, true);
  reply.resolve({ thread: { id: newThread } });
  await pending;
  assert.equal((await invoke('activate-thread', otherThread)).ok, true);
  assert.equal(await invoke('resume-thread'), otherThread);
  assert.equal(await invoke('resume-thread'), null);
});

test('a lost turn acknowledgement is not retried and does not create a pin', async () => {
  const { engine, send, owners, invoke } = setup();
  let calls = 0;
  engine.send = () => { calls++; throw Error('outcome unknown'); };
  await assert.rejects(send('turn/start', { threadId: newThread }), /outcome unknown/);
  assert.equal(calls, 1);
  assert.equal(owners.has(newThread), false);
  assert.equal((await invoke('activate-thread', otherThread)).ok, true);
});

test('quota failover prepares the next manager without replaying and commits on acceptance', async () => {
  const { send, install, events, owners, end, invoke } = setup();
  await send('turn/start', { threadId: newThread });
  end(newThread, { codexErrorInfo: 'usageLimitExceeded' });
  await tick();
  assert.deepEqual(events, ['turn/start:native', 'login:other']);
  assert.equal(owners.get(newThread), 'native');
  assert.equal(await invoke('resume-thread'), newThread);
  await install()('turn/start', { threadId: newThread });
  assert.equal(owners.get(newThread), 'other');
  assert.deepEqual(events, ['turn/start:native', 'login:other', 'turn/start:other']);
});

test('a pin changed during acknowledgement is not overwritten by a late response', async () => {
  const { engine, send, owners } = setup();
  engine.send = async () => {
    owners.set(newThread, 'other');
    return { turn: { id: 'accepted' } };
  };
  await send('turn/start', { threadId: newThread });
  assert.equal(owners.get(newThread), 'other');
});

function renderer({ initial = null, resume = null, owner, busy = false } = {}) {
  const subscriptions = new Map(), timers = new Map(), actions = [], focus = [];
  let serial = 0;
  const context = {
    location: { protocol: 'app:', hostname: '-' },
    document: { visibilityState: 'visible', hasFocus: () => true },
    __cxpActiveThreadId: initial,
    __cxpNavigation: { pathname: '/', navigateToLocalConversation(id) { actions.push(['open', id]); } },
    __cxpPinThread: async (_, id) => { owner = id; return true; },
    __codexpp: {
      routingView: () => ({ threadOwner: { [otherThread]: owner } }),
      async owl(op, id) {
        if (op === 'resume-thread') return resume;
        if (op === 'focus-thread') return focus.push(id);
        actions.push([op, id]);
        return { busy };
      },
    },
    setTimeout(fn) { timers.set(++serial, fn); return serial; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener(type, fn) { subscriptions.set(type, fn); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../hub/renderer-owl-routing.js'), 'utf8'), context);
  return {
    actions, context, focus,
    navigate(id) { context.__cxpActiveThreadId = id; subscriptions.get('cxp-current-thread')(); },
    async flush() {
      await tick();
      for (const [id, fn] of [...timers]) {
        timers.delete(id);
        await fn();
      }
    },
  };
}

test('the renderer prepares the newly pinned chat and ignores superseded navigation', async () => {
  const ui = renderer();
  await ui.flush();
  ui.navigate(otherThread);
  await ui.flush();
  assert.deepEqual(ui.actions, []);
  await ui.context.__cxpPinThread(otherThread, 'other');
  await ui.flush();
  assert.deepEqual(ui.actions, [['activate-thread', otherThread]]);
  ui.navigate(otherThread);
  ui.navigate(newThread);
  await ui.flush();
  assert.equal(ui.actions.length, 1);
  ui.navigate(null);
  await ui.flush();
  assert.equal(ui.actions.length, 1);
  assert.equal(ui.focus.at(-1), null);
});

test('a hidden window cannot change the active account or continue a busy retry', async () => {
  const ui = renderer({ initial: otherThread, owner: 'other', busy: true });
  await ui.flush();
  assert.deepEqual(ui.actions, []);
  await ui.context.__cxpPinThread(otherThread, 'other');
  await ui.flush();
  ui.context.document.visibilityState = 'hidden';
  await ui.flush();
  assert.deepEqual(ui.actions, [['activate-thread', otherThread]]);
});

test('a replacement window restores only navigation, with no second submission', async () => {
  const ui = renderer({ resume: otherThread });
  await ui.flush();
  assert.deepEqual(ui.actions, [['open', otherThread]]);
});

test('an early quota failure waits until the opening RPC settles before preparing failover', async () => {
  const { engine, send, end, events, owners } = setup();
  engine.send = async () => {
    end(newThread, { codexErrorInfo: 'usageLimitExceeded' });
    await tick();
    assert.deepEqual(events, []);
    return { turn: { id: 'terminal' } };
  };
  await send('turn/start', { threadId: newThread });
  await tick();
  assert.deepEqual(events, ['login:other']);
  assert.equal(owners.get(newThread), 'native');
});

test('a late callback from the previous manager cannot submit under a new account', async () => {
  const { manager, install, invoke, events } = setup();
  await invoke('activate-thread', otherThread);
  install();
  await assert.rejects(manager.requestClient.sendRequest('turn/start', { threadId: otherThread }), /чат/i);
  assert.deepEqual(events, ['login:other']);
});

test('Aeon ignores a stale local pin, does not learn a pool owner or switch on quota', async () => {
  const { send, events, owners, invoke, end } = setup();
  await send('thread/startAeon', { threadId: otherThread });
  assert.equal((await invoke('activate-thread', otherThread)).dot, true);
  await send('turn/start', { threadId: otherThread });
  assert.equal((await invoke('activate-thread', null)).busy, true);
  end(otherThread, { codexErrorInfo: 'usageLimitExceeded' });
  await tick();
  assert.deepEqual(events, ['thread/startAeon:native', 'turn/start:native']);
  assert.equal(owners.get(otherThread), 'other');
});

test('resumed Dot uses account metadata and never becomes a local routing pin', async () => {
  const { manager, send, events, owners, end } = setup();
  manager.getConversation = () => ({ mode: 'durable', threadSource: 'aeon' });
  await send('thread/resume', { threadId: newThread });
  await send('turn/start', { threadId: newThread });
  end(newThread);
  assert.deepEqual(events, ['thread/resume:native', 'turn/start:native']);
  assert.equal(owners.has(newThread), false);
});

test('opening a new chat keeps a working Dot online while its account is available', async () => {
  const { send, events, invoke, view } = setup();
  await send('thread/startAeon', { threadId: newThread });
  assert.equal((await invoke('activate-thread', null)).accountId, 'native');
  assert.deepEqual(events, ['thread/startAeon:native']);
  view.accounts[0].usedPercent = 100;
  assert.equal((await invoke('activate-thread', null)).accountId, 'other');
  assert.deepEqual(events, ['thread/startAeon:native', 'login:other']);
});

test('pool status counts eligible accounts without sending account data to the view', async () => {
  const { view, invoke, state } = setup();
  view.accounts.push(
    { id: 'expired', planType: 'plus', sessionUnavailable: true },
    { id: 'paused', planType: 'pro' },
    { id: 'free', planType: 'free' },
    { id: 'full', planType: 'plus', usageWindows: { fiveHour: { windowMins: 300, usedPercent: 100 } } },
  );
  state.learnedIneligible.paused = 'disabled';
  const status = await invoke('pool-status');
  assert.deepEqual({ ...status }, { available: 2, total: 6, enabled: true });
});

test('manual mode ignores auto-assigned threads, retains manual pins and never fails over on quota', async () => {
  const { state, send, invoke, end, owners, events } = setup();
  state.autoRoute = false;
  state.poolAssigned[otherThread] = true;
  delete state.manualPins[otherThread];
  await send('turn/start', { threadId: otherThread });
  end(otherThread, { codexErrorInfo: 'usageLimitExceeded' });
  await tick();
  await send('turn/start', { threadId: newThread });
  end(newThread);
  assert.equal(owners.has(newThread), false);
  assert.deepEqual(events, ['turn/start:native', 'turn/start:native']);
  delete state.poolAssigned[otherThread];
  state.manualPins[otherThread] = 'other';
  assert.equal((await invoke('activate-thread', otherThread)).accountId, 'other');
  assert.equal(events.at(-1), 'login:other');
  assert.equal((await invoke('pool-status')).enabled, false);
});

test('exhaustion discovered at send prepares a replacement only after RPC and never sends twice', async () => {
  const { view, send, invoke, install, owners, events } = setup();
  view.accounts[0].usageWindows = { fiveHour: { windowMins: 300, usedPercent: 100 } };
  await assert.rejects(send('turn/start', { threadId: newThread }), /Пул готовит/);
  assert.deepEqual(events, []);
  await tick();
  assert.deepEqual(events, ['login:other']);
  assert.equal(owners.has(newThread), false);
  assert.equal(await invoke('resume-thread'), newThread);
  await install()('turn/start', { threadId: newThread });
  assert.equal(owners.get(newThread), 'other');
  assert.deepEqual(events, ['login:other', 'turn/start:other']);
});

test('a fully exhausted pool never falls back to the default or sends a request', async () => {
  const { view, send, invoke, events } = setup();
  view.accounts.forEach(a => { a.usedPercent = 100; });
  assert.equal((await invoke('pool-status')).available, 0);
  assert.equal((await invoke('activate-thread', null)).empty, true);
  await assert.rejects(send('turn/start', { threadId: newThread }), /нет доступных подписок/);
  await tick();
  assert.deepEqual(events, []);
});

for (const variant of ['httpConnectionFailed', 'responseStreamConnectionFailed',
  'responseStreamDisconnected', 'responseTooManyFailedAttempts']) {
  test('Pro weekly exhaustion with HTTP 429 takes precedence over pool activation for ' + variant, async () => {
    const { view, send, end, events, invoke } = setup();
    const pro = view.accounts[0];
    pro.planType = 'pro';
    await send('turn/start', { threadId: newThread });
    pro.usedPercent = 100;
    end(newThread, { codexErrorInfo: { [variant]: { httpStatusCode: 429, retryAfter: 240 } }, message: 'Usage limit reached' });
    await tick();
    assert.deepEqual(events, ['turn/start:native']);
    assert.equal(pro.pause?.kind, 'limited');
    assert.equal((await invoke('pool-status')).available, 1);
    await assert.rejects(send('turn/start', { threadId: newThread }), /приостановил/);
    assert.deepEqual(events, ['turn/start:native']);
  });
}

test('a spending restriction blocks the current account without login or replay', async () => {
  const { view, send, events } = setup();
  view.accounts[0].spendControlReached = true;
  await assert.rejects(send('turn/start', { threadId: newThread }), /ограничил/);
  await tick();
  assert.deepEqual(events, []);
});

test('a weekly-only Pro stays active until exhausted and never automatically resubmits a prompt', async () => {
  const { view, send, end, events, invoke } = setup();
  const pro = view.accounts[0];
  pro.planType = 'pro';
  pro.usageWindows = { weekly: { windowMins: 10080, usedPercent: 37 }, fiveHour: null, other: [] };
  await send('turn/start', { threadId: newThread });
  end(newThread);
  assert.deepEqual(events, ['turn/start:native']);
  pro.usageWindows.weekly.usedPercent = 100;
  await assert.rejects(send('turn/start', { threadId: newThread }), /Пул готовит/);
  await tick();
  assert.deepEqual(events, ['turn/start:native', 'login:other']);
  assert.equal((await invoke('pool-status')).available, 1);
  pro.usageWindows.weekly.usedPercent = 0;
  assert.equal((await invoke('pool-status')).available, 2);
  await invoke('focus-thread', newThread);
  assert.deepEqual(events, ['turn/start:native', 'login:other']);
});

test('expiry of a 429 hold alone does not log in or resend and the next request consults the quota', async () => {
  for (const exhausted of [false, true]) {
    const { view, send, end, events, invoke } = setup();
    const pro = view.accounts[0];
    pro.planType = 'pro';
    await send('turn/start', { threadId: newThread });
    end(newThread, { status: 429, retryAfter: 240 });
    await tick();
    assert.equal(pro.requestPause.kind, 'limited');
    await assert.rejects(send('turn/start', { threadId: newThread }), /приостановил/);
    pro.requestPause.until = Date.now() - 1;
    pro.pause = null;
    pro.usedPercent = exhausted ? 100 : 50;
    await invoke('focus-thread', newThread);
    await tick();
    assert.deepEqual(events, ['turn/start:native']);
    if (exhausted) {
      await assert.rejects(send('turn/start', { threadId: newThread }), /Пул готовит/);
      await tick();
      assert.deepEqual(events, ['turn/start:native', 'login:other']);
    } else {
      await send('turn/start', { threadId: newThread });
      assert.deepEqual(events, ['turn/start:native', 'turn/start:native']);
    }
  }
});

test('unavailable credential is skipped before login, not retried across the manager boundary', async () => {
  const { view, invoke, accounts, events } = setup();
  view.accounts[0].usedPercent = 100;
  view.accounts.push({ id: 'third', accountId: 'third', planType: 'plus', usedPercent: 80, windowMins: 10080 });
  const activate = accounts.activate;
  accounts.activate = (id, opts) => id === 'other' && opts.prepare ? { ok: false } : activate(id, opts);
  assert.equal((await invoke('activate-thread', null)).accountId, 'third');
  assert.deepEqual(events, ['login:third']);
  assert.equal((await invoke('pool-status')).available, 1);
});

test('disabling pool while a credential is prepared cancels the unsent login', async () => {
  const { state, invoke, accounts, events } = setup();
  const activate = accounts.activate;
  accounts.activate = (id, opts) => {
    if (opts.prepare) state.autoRoute = false;
    return activate(id, opts);
  };
  assert.equal((await invoke('activate-thread', otherThread)).ok, false);
  assert.deepEqual(events, []);
});

test('external quota failures and stray notifications leave the ChatGPT pool alone', async () => {
  const { send, end, events, invoke } = setup();
  await send('turn/start', { threadId: newThread, model: 'cxp/example/mock' });
  end(newThread, { codexErrorInfo: 'usageLimitExceeded' });
  await tick();
  assert.equal((await invoke('pool-status')).available, 2);
  assert.deepEqual(events, ['turn/start:native']);
});

test('a first login completed after launch binds to the native slot without replacing the manager', async () => {
  const f = setup(false);
  f.state.autoRoute = false;
  await tick();
  f.signIn();
  await f.send('turn/start', { threadId: newThread });
  assert.deepEqual(f.events, ['turn/start:native']);
});

function pauseFixture(pool = false) {
  const f = setup();
  f.state.autoRoute = pool;
  const thread = newThread;
  const latest = { id: 'accepted', status: 'failed' };
  const error = { codexErrorInfo: 'usageLimitExceeded' };
  function complete(problem = error, status = 'failed') {
    f.notify({ method: 'turn/completed', params: { threadId: thread, turn: { id: latest.id, status, error: problem } } });
  }
  function bind() {
    const m = f.current();
    m.readThread = async id => ({ thread: { id, status: { type: 'systemError' }, turns: [latest] } });
    m.listThreadTurns = async (id, opts) => {
      assert.equal(id, thread);
      assert.equal(opts.limit, 1);
      assert.equal(opts.itemsView, 'notLoaded');
      return { response: { data: [latest] } };
    };
    m.startEmptyTurn = async (id, opts) => {
      assert.equal(id, thread);
      assert.equal(opts.turnTrigger, 'resume_interrupted_task');
      assert.deepEqual([...opts.continuationInput], []);
      await m.requestClient.sendRequest('turn/start', { threadId: id, input: [] });
    };
  }
  bind();
  return { ...f, latest, thread, complete, bind, error,
    viewPause: () => f.invoke('paused-turn', { thread }),
    resume: view => f.invoke('continue-turn', { thread, key: view.key, target: view.target }),
    start: () => f.send('turn/start', { threadId: thread }) };
}

test('quota pause survives a pool login, requires the new identity and continues exactly once', async () => {
  const f = pauseFixture(true);
  await f.start();
  f.complete();
  await Promise.resolve();
  await Promise.resolve();
  const old = await f.viewPause();
  assert.ok(old && !old.changed);
  await tick();
  await tick();
  assert.deepEqual(f.events, ['turn/start:native', 'login:other']);
  f.install();
  f.bind();
  await f.invoke('focus-thread', f.thread);
  const updated = await f.viewPause();
  assert.equal(updated.changed, true);
  assert.equal(await f.resume(old), false);
  const results = await Promise.all([f.resume(updated), f.resume(updated)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(await f.viewPause(), null);
  assert.deepEqual(f.events, ['turn/start:native', 'login:other', 'turn/start:other']);
});

test('429 remains blocked through Retry-After, no replay on timer or chat navigation', async () => {
  const f = pauseFixture(true);
  await f.start();
  f.complete({ status: 429, retryAfter: 500, codexErrorInfo: 'usageLimitExceeded' });
  await tick();
  const paused = await f.viewPause();
  assert.equal(paused.kind, 'limited');
  assert.equal(paused.blocked, true);
  assert.ok(paused.until > Date.now() + 490000);
  assert.equal(await f.resume(paused), false);
  await f.invoke('focus-thread', otherThread);
  assert.equal(await f.invoke('paused-turn', { thread: otherThread }), null);
  f.view.accounts[0].requestPause.until = Date.now() - 1;
  f.view.accounts[0].pause = null;
  assert.equal(await f.resume(paused), false);
  await f.invoke('focus-thread', f.thread);
  assert.deepEqual(f.events, ['turn/start:native']);
  assert.ok(await f.resume(await f.viewPause()));
  assert.equal(await f.viewPause(), null);
});

test('intermediate errors followed by success, cancellation, retry or access denial do not become bookmarks', async () => {
  for (const [status, willRetry, endError] of [
    ['completed', false, null], ['interrupted', false, null], ['failed', true, null], ['failed', false, { status: 403 }],
  ]) {
    const f = pauseFixture();
    await f.start();
    f.notify({ method: 'error', params: { threadId: f.thread, turnId: f.latest.id, error: f.error, willRetry } });
    assert.equal(await f.viewPause(), null);
    f.complete(endError, status);
    await tick();
    assert.equal(await f.viewPause(), null);
  }
});

test('failure without terminal details uses the matching final error notification', async () => {
  const f = pauseFixture();
  await f.start();
  f.notify({ method: 'error', params: { threadId: f.thread, turnId: f.latest.id, error: f.error, willRetry: false } });
  f.complete(null);
  await tick();
  const view = await f.viewPause();
  assert.equal(view.kind, 'quota');
  assert.equal(await f.invoke('dismiss-pause', { thread: f.thread, key: 'stale' }), false);
  assert.equal(await f.invoke('dismiss-pause', { thread: f.thread, key: view.key }), true);
  assert.equal(await f.viewPause(), null);
  assert.deepEqual(f.events, ['turn/start:native']);
});

test('rejected starts preserve the bookmark and an accepted manual follow-up removes it', async () => {
  const f = pauseFixture();
  await f.start();
  f.complete();
  await tick();
  const paused = await f.viewPause();
  f.engine.send = async () => { throw Error('rejected'); };
  await assert.rejects(f.start(), /rejected/);
  assert.equal((await f.viewPause()).key, paused.key);
  f.engine.send = async () => ({ turn: { id: 'manual' } });
  await f.start();
  assert.equal(await f.viewPause(), null);
});

test('pause survives a second failure before its delayed start acknowledgment', async () => {
  const f = pauseFixture();
  await f.start();
  f.complete();
  await tick();
  const old = await f.viewPause();
  f.engine.send = async () => {
    f.latest.id = 'failed-again';
    f.complete();
    return { turn: { id: f.latest.id } };
  };
  await f.start();
  assert.notEqual((await f.viewPause()).key, old.key);
  assert.equal(await f.resume(old), false);
});

test('stale last turn, active server, missing focus and known exhausted manual quota block continuation', async () => {
  const f = pauseFixture();
  await f.start();
  f.complete();
  await tick();
  const paused = await f.viewPause();
  f.latest.status = 'completed';
  assert.equal(await f.resume(paused), false);
  f.latest.status = 'failed';
  f.latest.id = 'different';
  assert.equal(await f.resume(paused), false);
  f.latest.id = 'accepted';
  f.sender.isFocused = () => false;
  assert.equal(await f.resume(paused), false);
  f.sender.isFocused = () => true;
  f.view.accounts[0].usedPercent = 100;
  f.view.accounts[0].resetAt = Date.now() + 900000;
  assert.equal((await f.viewPause()).blocked, true);
  assert.equal(await f.resume(paused), false);
  f.view.accounts[0].usedPercent = 0;
  f.manager.readThread = async id => ({ thread: { id, status: { type: 'active' }, turns: [f.latest] } });
  assert.equal(await f.resume(paused), false);
  assert.deepEqual(f.events, ['turn/start:native']);
});

test('HTTP hold on the earlier error survives a less specific terminal usage failure', async () => {
  const f = pauseFixture(true);
  await f.start();
  f.notify({ method: 'error', params: { threadId: f.thread, turnId: f.latest.id,
    error: { status: 429, retryAfter: 240 }, willRetry: false } });
  f.complete();
  await tick();
  const view = await f.viewPause();
  assert.ok(view.blocked && view.until > Date.now() + 230000);
  assert.deepEqual(f.events, ['turn/start:native']);
});
