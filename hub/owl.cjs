// Owl hosts the local AppServerManager in a separate Electron utility process.
// The port is sent directly to that process. There is no listening network port.
'use strict';
const guard = require('./request-guard.cjs');
function endpoint(port, handle) {
  const waiting = new Map();
  let serial = 0;
  port.on('message', async ({ data }) => {
    const { id, op, args, value, failed } = data;
    if (!op) {
      const pair = waiting.get(id);
      if (!pair) return;
      clearTimeout(pair.timer);
      waiting.delete(id);
      if (failed) pair.reject(Error('Codex++ could not complete an account operation'));
      else pair.resolve(value);
      return;
    }
    try {
      port.postMessage({ id, value: await handle(op, ...args) });
    } catch {
      port.postMessage({ id, failed: true });
    }
  });
  port.on('close', () => {
    for (const pair of waiting.values()) {
      clearTimeout(pair.timer);
      pair.reject(Error('Codex++ host closed'));
    }
    waiting.clear();
  });
  port.start();
  return (op, ...args) =>
    new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(Error('Codex++ host timeout'));
      }, 30000);
      waiting.set(id, { resolve, reject, timer });
      port.postMessage({ id, op, args });
    });
}

let callHost, poolStatus, pauseAction;
let protectionDialog = false;
async function changeProtection(electron, event, enabled) {
  if (typeof enabled !== 'boolean' || process.platform !== 'darwin' || protectionDialog)
    throw Error('Protection setting unavailable');
  const store = require('./store.cjs');
  const parent = electron.BrowserWindow.fromWebContents(event.sender);
  if (!parent?.isFocused()) throw Error('Open the account menu in the active window');
  const frame = event.senderFrame;
  protectionDialog = true;
  try {
    const result = await electron.dialog.showMessageBox(parent, {
      type: 'warning', defaultId: 0, cancelId: 0,
      buttons: ['Отмена', enabled ? 'Зашифровать' : 'Отключить шифрование'],
      message: enabled ? 'Зашифровать список аккаунтов?' : 'Отключить шифрование списка аккаунтов?',
      detail: enabled
        ? 'Для чтения accounts.json понадобится ключ из Связки ключей этого Mac. Без него потребуется повторный вход. Основной вход Codex, история и старые копии останутся без изменений.'
        : 'Данные входа дополнительных аккаунтов будут сохранены в accounts.json без шифрования.',
    });
    if (result.response !== 1) return false;
    if (event.sender.isDestroyed() || frame !== event.sender.mainFrame || !frame.url.startsWith('app://-/'))
      throw Error('Window changed');
    store.setProtection(enabled);
    return true;
  } finally {
    protectionDialog = false;
  }
}
function attach(child) {
  const { MessageChannelMain } = require('electron');
  const { port1, port2 } = new MessageChannelMain();
  const accounts = require('./accounts.cjs');
  const store = require('./store.cjs');
  const routing = require('./routing.cjs');
  const tokens = require('./tokens.cjs');
  const providers = require('./providers.cjs');
  const gateway = require('./provider-gateway.cjs');
  const usage = require('./usage.cjs');
  const { bookmarks, validThread, identity } = require('./paused-turns.cjs');
  const pauses = bookmarks(store.userDataDir());
  function changed(result) {
    if (result) require('./profile-menu-submenu.cjs').pauseChanged(require('electron'));
    return result;
  }
  function pauseView(thread) {
    const row = pauses.get(thread);
    if (!row) return null;
    const { accounts: list, activeAccountId: active } = store.publicView();
    const current = list.find(a => a.id === active);
    const target = identity(current);
    const source = list.find(a => identity(a) === row.source);
    const hold = current?.pause || (row.kind === 'limited' && source?.pause);
    const { fiveHour, weekly, other } = routing.usageForAccount(current || {});
    const reset = Math.max(0, ...[fiveHour, weekly, ...other].filter(w => w?.usedPercent >= 100)
      .map(w => w.resetAt || 0));
    const until = Math.max(hold?.until || 0, reset);
    return { key: row.key, kind: row.kind, target, changed: target !== row.source,
      blocked: !target || !!hold || current.sessionUnavailable || guard.restricted(current) || until > Date.now(), until };
  }
  pauseAction = async (op, data) => {
    const thread = data?.thread;
    if (!validThread(thread)) return null;
    if (op === 'dismiss-pause') return changed(pauses.remove(thread, data.key));
    const view = pauseView(thread);
    if (op === 'paused-turn') return view;
    if (!view || view.blocked || data.key !== view.key || data.target !== view.target) return false;
    const current = store.findAccount(store.publicView().activeAccountId);
    if (!current || identity(current) !== view.target) return false;
    return invoke('continue-turn', { thread, key: view.key, turn: pauses.get(thread).turn,
      account: current.id, identity: current.accountId });
  };
  const transientFailed = new Map();
  const TRANSIENT_COOLDOWN_MS = 75000;
  const USAGE_FRESH_MS = 65000;
  // A cold usage probe spawns a disposable app-server and performs network
  // requests for every account. Never hold up a turn for it: capped quickly,
  // the probe keeps running in the background and updates the shared store.
  const USAGE_WAIT_MS = 300;
  function bounded(promise, ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      Promise.resolve(promise).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
  }
  async function refreshUsage() {
    try {
      await bounded(usage.refreshAll(), USAGE_WAIT_MS);
    } catch {}
  }
  function pruneTransientFailed(accounts) {
    for (const [id, failedAt] of transientFailed) {
      const account = accounts.find((candidate) => candidate.id === id);
      if (!account) {
        transientFailed.delete(id);
        continue;
      }
      const now = Date.now();
      if (
        now - failedAt >= TRANSIENT_COOLDOWN_MS &&
        typeof account.usageAt === 'number' &&
        account.usageAt > failedAt &&
        now - account.usageAt <= USAGE_FRESH_MS &&
        !account.usageError &&
        !routing.usageForAccount(account).exhausted
      ) {
        transientFailed.delete(id);
      }
    }
  }
  function snapshot(exclude = []) {
    const list = store.accounts();
    pruneTransientFailed(list);
    const state = routing.read();
    const available = routing.poolMembers(list, new Set([...transientFailed.keys(), ...exclude]), state.learnedIneligible);
    return { list, state, available };
  }
  poolStatus = () => {
    const { list, state, available } = snapshot();
    return { enabled: state.autoRoute, available: available.length, total: list.length };
  };
  async function resolve(opts) {
    const thread = opts.threadId;
    let pool = snapshot(opts.exclude);
    const activeId = opts.current || store.publicView().activeAccountId;
    const active = () => pool.list.find(a => a.id === activeId);
    const pause = guard.active(active());
    if (pause) return { source: 'paused', pause };
    if (pool.state.autoRoute && opts.refresh !== false) {
      await refreshUsage();
      pool = snapshot(opts.exclude);
      const updatedPause = guard.active(active());
      if (updatedPause) return { source: 'paused', pause: updatedPause };
    }
    if (guard.restricted(active())) return { source: 'restricted' };
    const { list, state, available } = pool;
    const owner = thread ? state.threadOwner[thread] ?? null : null;
    if (state.storageError) return { accountId: null, source: 'damaged' };
    if (opts.identity && !list.some(a => a.id === opts.current && a.accountId === opts.identity))
      return { accountId: null, source: 'changed' };
    const pin = thread && state.manualPins?.[thread];
    if (pin) {
      const expected = state.pinIdentities?.[thread];
      const usable = (state.autoRoute ? available : list).some(account => account.id === pin && !guard.active(account) &&
        !guard.restricted(account) &&
        (!expected || expected === account.accountId));
      return { accountId: usable ? pin : null, source: usable ? 'pin' : 'locked', pooled: state.autoRoute, owner, reassign: false };
    }
    if (!state.autoRoute) {
      const current = list.find(account => account.id === opts.current);
      return {
        accountId: current?.id || store.publicView().defaultAccountId || list[0]?.id || null,
        source: 'manual', owner, reassign: false,
      };
    }
    // History is diagnostic only. Never undo a user choice or successful
    // failover because another account once served this thread.
    const current = available.find(a => a.id === opts.current);
    const id = current?.id ||
      routing.chooseAccount(available, null, state.learnedIneligible)?.accountId;
    if (!id) return { accountId: null, owner, source: 'empty' };
    return {
      accountId: id, owner, source: current ? 'current' : 'new',
      reassign: id !== owner,
    };
  }
  const invoke = endpoint(port1, async (op, a, b, c) => {
    switch (op) {
      case 'view':
        return store.publicView();
      case 'resolve': {
        const result = await resolve(a);
        if (validThread(a.threadId)) {
          try { result.pauseKey = pauses.get(a.threadId)?.key; } catch {}
        }
        return result;
      }
      case 'pause-turn': {
        const account = store.findAccount(b);
        if (account && account.accountId === c.identity)
          return changed(pauses.save(a, c.turn, c.kind, account));
        return false;
      }
      case 'accepted-turn':
        return changed(pauses.remove(a, b));
      case 'can-continue': {
        const view = pauseView(a.thread);
        return !!view && view.key === a.key && !view.blocked &&
          store.publicView().activeAccountId === a.account && identity(store.findAccount(a.account)) === view.target;
      }
      case 'can-activate': {
        const { list, state, available } = snapshot();
        if (state.storageError || state.autoRoute !== c.pooled) return false;
        const pin = c.thread && state.manualPins?.[c.thread];
        if ((pin || null) !== (c.pinned ? a : null)) return false;
        if (pin && state.pinIdentities?.[c.thread] && state.pinIdentities[c.thread] !== b) return false;
        const previous = list.find(account => account.id === c.previous);
        if (guard.active(previous) || guard.restricted(previous)) return false;
        return (state.autoRoute ? available : list).some(account => account.id === a && account.accountId === b &&
          !guard.active(account) && !guard.restricted(account));
      }
      case 'service-pause': {
        const account = store.findAccount(a);
        if (account && account.accountId === b) store.pauseRequests(account, c);
        return true;
      }
      case 'mark-failed':
        if (a && routing.read().autoRoute) {
          transientFailed.set(a, Date.now());
        }
        return true;
      case 'learn':
        // A manual pin made while the server was acknowledging the turn wins.
        if (a && b && routing.ownerOf(a) === c && routing.read().autoRoute) {
          routing.learnThreadOwner(a, b, true);
        }
        return true;
      case 'prepare':
        return accounts.activate(a, { prepare: true });
      case 'commit':
        return accounts.activate(a, { commit: true, transient: b === true, expectedAccountId: c });
      case 'refresh':
        return tokens.tokenForHost('local', a);
      case 'catalog':
        return providers.catalog();
      case 'route':
        return providers.read().routes?.[a] ?? null;
      case 'prepare-provider':
        return gateway.prepare(a, b);
      case 'bind':
        gateway.bind(a, b);
        return true;
      default:
        throw Error('Unsupported request');
    }
  });
  callHost = invoke;
  child.once('exit', () => {
    if (callHost === invoke) callHost = poolStatus = pauseAction = null;
    port1.close();
  });
  child.postMessage({ type: 'codexpp:attach' }, [port2]);
}
function register() {
  const electron = require('electron');
  const { ipcMain } = electron;
  // On Owl only the private utility MessagePort may receive credentials.
  for (const name of ['auth-refresh', 'activate', 'logout-plan', 'logout-commit', 'assign'])
    ipcMain.removeHandler?.('codexpp:' + name);
  require('./profile-menu-submenu.cjs').install(electron);
  ipcMain.handle('codexpp:owl', async (e, op, id) => {
    if (!e.senderFrame || e.senderFrame !== e.sender?.mainFrame || !e.senderFrame.url?.startsWith('app://-/'))
      throw Error('Unexpected origin');
    if (op === 'pool-status') return poolStatus?.() ?? null;
    if (op === 'protect-accounts') return changeProtection(electron, e, id);
    if (!callHost) return null;
    if (['paused-turn', 'dismiss-pause', 'continue-turn'].includes(op)) {
      if (op === 'continue-turn' && !e.sender.isFocused()) return false;
      return pauseAction(op, id);
    }
    if (op === 'status' || op === 'resume-thread') return callHost(op);
    if (op === 'activate-thread' || op === 'focus-thread') {
      const threadId = typeof id === 'string' && id ? id : null;
      if (threadId && !/^[a-f0-9-]{36}$/i.test(threadId)) throw Error('Invalid thread');
      return callHost(op, threadId);
    }
    if (op === 'select' && typeof id === 'string' && require('./store.cjs').findAccount(id))
      return callHost('select', id);
    if (op === 'remove' && typeof id === 'string') {
      const accounts = require('./accounts.cjs');
      const plan = await accounts.logoutPlan(id);
      if (!plan.ok) return null;
      if (plan.next) await callHost('select', plan.next);
      if (plan.signOut) await callHost('logout');
      return accounts.logoutCommit(id, plan.next);
    }
    throw Error('Unsupported account action');
  });
}

function utility() {
  let main,
    connection,
    manager,
    selected,
    selectedIdentity,
    queue = Promise.resolve();
  const running = new Set();
  const localTurns = new Map();
  const continuing = new Set();
  // Aeon conversations belong to a ChatGPT identity. Keep their routing
  // entirely outside threadOwner, provider tickets and quota failover.
  const dots = new Map();
  let durableManager;
  const aeon = value => value?.threadStartKind === 'aeon' || value?.threadSource === 'aeon';
  function isDot(id) {
    if (!id) return false;
    return dots.has(id) || (!durableManager?.disposed && aeon(durableManager?.getConversation?.(id))) ||
      (!manager?.disposed && aeon(manager?.getConversation?.(id)));
  }
  const failureKeys = new Set();
  let activeThread = null;
  let returnTo = null;
  let limitedThread = null;
  let pendingRequests = 0;
  let switching = false;
  let loginUnconfirmed = false;
  const busy = () => running.size > 0 || pendingRequests > 0;
  const ready = new Promise((resolve) => {
    main = resolve;
  });
  const call = async (...args) => (await ready)(...args);
  function serial(fn) {
    const result = queue.then(fn, fn);
    queue = result.catch(() => {});
    return result;
  }
  // account/login/start invalidates Owl's manager, direct RPC port and window.
  // Never run it from a manager request or continue a request across a login.
  async function select(id, transient = true, threadId, route) {
    if (!connection || !id) throw Error('No active connection');
    const engine = connection;
    const view = await call('view');
    const current = view.accounts.find((a) => a.id === id);
    if (!current) throw Error('Choose an available account in the Codex++ menu');
    if (current.pause || current.usageRestricted) throw Error('Запросы для аккаунта приостановлены.');
    if (loginUnconfirmed || selected !== id || (selectedIdentity && selectedIdentity !== current.accountId)) {
      if (busy()) throw Error('Another account has an active turn or request');
      const result = await call('prepare', id).catch(() => null);
      if (!result?.ok) {
        const latest = await call('view');
        if (latest.accounts.find(a => a.id === id)?.pause) throw Error('Запросы для аккаунта приостановлены.');
        if (route?.pooled && !route.pinned) return null;
        throw Error('Sign in again via the Codex++ menu');
      }
      if ((current.accountId && current.accountId !== result.credentials.chatgptAccountId) ||
          (route && !(await call('can-activate', id, result.credentials.chatgptAccountId, route))))
        throw Error('Доступные подписки изменились.');
      if (connection !== engine) throw Error('Connection changed');
      if (busy()) throw Error('Another account has an active turn or request');
      if (threadId !== undefined && activeThread !== threadId) throw Error('Chat changed during account selection');
      switching = true;
      loginUnconfirmed = true;
      returnTo = limitedThread = null;
      try {
        const response = await engine.sendAppServerRequest('account/login/start', {
          type: 'chatgptAuthTokens',
          ...result.credentials,
        });
        if (engine !== connection || response?.type !== 'chatgptAuthTokens') throw Error('Unexpected engine login response');
        selected = id;
        selectedIdentity = result.credentials.chatgptAccountId;
        loginUnconfirmed = false;
        if (threadId && activeThread === threadId) returnTo = { threadId, accountId: id, expires: Date.now() + 30000 };
      } catch (error) {
        const signal = guard.classify(error);
        if (signal) await call('service-pause', id, current.accountId, signal).catch(() => {});
        throw error;
      } finally {
        switching = false;
      }
    }
    if (view.activeAccountId !== id || (!transient && view.defaultAccountId !== id)) {
      loginUnconfirmed = true;
      const result = await call('commit', id, transient, current.accountId);
      if (!result?.ok) throw Error('Could not save this account selection');
      loginUnconfirmed = false;
      return result.view;
    }
    return view;
  }
  async function activate(target, automaticOnly = false) {
    if (!connection) return { ok: false, pending: true };
    if (busy()) return { ok: false, busy: true };
    if (isDot(target)) return { ok: true, dot: true };
    if (target && (await call('route', target))) return { ok: true, external: true };
    const exclude = [];
    for (;;) {
      const resolved = await call('resolve', {
        threadId: target, refresh: !automaticOnly && !exclude.length, current: selected, identity: selectedIdentity, exclude,
      });
      if (target !== activeThread || isDot(target)) return { ok: false, stale: true };
      const pinned = resolved?.source === 'pin';
      const pooled = pinned ? resolved.pooled : resolved?.source !== 'manual';
      if (automaticOnly && (!pooled || pinned)) return { ok: false, disabled: true };
      const id = resolved?.accountId;
      if (!id || exclude.includes(id)) return { ok: false, empty: true };
      if (busy()) return { ok: false, busy: true };
      try {
        const route = { thread: target, pooled, pinned, previous: selected };
        if (await select(id, true, target, route)) return { ok: true, accountId: id };
        exclude.push(id);
        await call('mark-failed', id);
      } catch (e) {
        // Once login was attempted, never guess which session is active.
        return { ok: false, busy: busy(), error: String(e?.message || e) };
      }
    }
  }
  async function continueTurn(data) {
    const { thread, turn, account, identity } = data;
    const m = manager;
    const current = () => m && m === manager && !m.disposed && !loginUnconfirmed &&
      thread === activeThread && !isDot(thread) && selected === account && selectedIdentity === identity &&
      !running.has(thread);
    if (!current() || continuing.has(thread) || switching) return false;
    continuing.add(thread);
    try {
      // Check the authoritative last turn after a restart or pool switch.
      // Never replay the original prompt, tool result or attachments.
      const requestOptions = { timeoutMs: 10000 };
      const paged = typeof m.listThreadTurns === 'function';
      const { thread: state } = await m.readThread(thread, { includeTurns: !paged, requestOptions });
      const last = paged ? (await m.listThreadTurns(thread, {
        itemsView: 'notLoaded', sortDirection: 'desc', limit: 1, requestOptions,
      })).response.data[0] : state?.turns?.at(-1);
      if (state?.id !== thread || state.status?.type === 'active' || last?.id !== turn ||
          last.status !== 'failed' || await call('route', thread)) return false;
      const route = await call('resolve', { threadId: thread, refresh: true, current: account, identity });
      if (route?.accountId !== account || route.pauseKey !== data.key ||
          !await call('can-continue', data) || !current()) return false;
      await m.startEmptyTurn(thread, { turnTrigger: 'resume_interrupted_task', continuationInput: [] });
      return true;
    } finally {
      continuing.delete(thread);
    }
  }
  function attachPort(port) {
    main(
      endpoint(port, async (op, id) => {
        switch (op) {
          case 'status': {
            const data = connection
              ? await connection.sendAppServerRequest('account/read', { refreshToken: false })
              : null;
            return {
              connected: !!connection,
              manager: !!manager,
              authenticated: data?.account?.type === 'chatgpt',
              running: running.size,
              selected: !!selected,
            };
          }
          case 'continue-turn':
            return protect(continueTurn)(id);
          case 'select':
            return serial(async () => {
              const view = await select(id, false);
              returnTo = activeThread = null;
              return view;
            });
          case 'resume-thread':
            // Only a thread id survives a window replacement, never a draft or a request.
            return serial(() => {
              const next = returnTo;
              returnTo = null;
              return next && next.accountId === selected && next.expires > Date.now() ? next.threadId : null;
            });
          case 'focus-thread':
            // Navigation can cancel pending work, never authorize a login.
            if (activeThread !== id) limitedThread = null;
            activeThread = id || null;
            return true;
          case 'activate-thread': {
            const target = id || null;
            activeThread = target;
            return serial(() => activate(target));
          }
          case 'logout':
            return serial(async () => {
              if (busy()) throw Error('Wait for the running turn');
              switching = true;
              try {
                await connection.sendAppServerRequest('account/logout');
                selectedIdentity = selected = activeThread = returnTo = limitedThread = null;
              } finally {
                switching = false;
              }
              return true;
            });
          default:
            throw Error('Unsupported action');
        }
      }),
    );
  }
  async function bindNative(c, view) {
    const account = view.accounts.find(a => a.id === 'native');
    if (!account || !c || selected || loginUnconfirmed) return;
    const data = await c.sendAppServerRequest('account/read', { refreshToken: false });
    if (c === connection && !selected && !loginUnconfirmed && data?.account?.type === 'chatgpt') {
      selected = 'native';
      selectedIdentity = account.accountId;
    }
  }
  function connect(c) {
    // Newer Codex releases open both the local stdio app-server and a
    // long-lived WebSocket app-server whose host kind is also "local".
    // Account switching must always talk to the stdio engine that owns the
    // conversation; binding the durable socket rejects account/login/start.
    if (!c.isLocalAppServerConnection()) return;
    if (c.hostId !== 'local' || c.options?.transport?.kind !== 'stdio') return;
    connection = c;
    loginUnconfirmed = false;
    selectedIdentity = selected = activeThread = returnTo = limitedThread = null;
    // The local engine already loads the imported native session on startup.
    // Keep the live choice across reconnects, including a pool failover.
    serial(async () => {
      const v = await call('view');
      if (c !== connection) return;
      const id = v.activeAccountId ?? v.defaultAccountId;
      if (!id) return;
      if (id === 'native') await bindNative(c, v);
      else await select(id);
    }).catch(() => console.warn('Codex++ account restoration unavailable'));
  }
  function isUsageLimitError(error) {
    if (!error) return false;
    const info = error.codexErrorInfo ?? error.errorInfo ?? error.codex_error_info ?? '';
    const infoText = typeof info === 'string' ? info : JSON.stringify(info ?? '');
    const message = typeof error.message === 'string' ? error.message : '';
    return /usageLimitExceeded|usage_limit_exceeded|insufficient_quota|quota_exceeded/i.test(infoText) ||
      /usage limit|(?:exceeded|exhausted|reached).{0,30}quota|quota.{0,30}(?:exceeded|exhausted|reached)/i.test(message);
  }
  function noteUsageFailure(threadId, turnId, error) {
    if (!threadId || !error || isDot(threadId)) return;
    const signal = guard.classify(error);
    if (!signal && !isUsageLimitError(error)) return;
    if (turnId) {
      const key = `${threadId}:${turnId}`;
      if (failureKeys.has(key)) return;
      failureKeys.add(key);
      if (failureKeys.size > 200) {
        const oldest = failureKeys.values().next().value;
        if (oldest) failureKeys.delete(oldest);
      }
    }
    // Ignore errors from an external provider or a retired generation. They
    // must not evict the currently selected ChatGPT account from the pool.
    const live = localTurns.get(threadId);
    const account = live?.account;
    if (account) {
      if (turnId && (!signal || signal.kind === 'limited')) {
        call('pause-turn', threadId, account, {
          turn: turnId, kind: signal?.kind || 'quota', identity: live.identity,
        }).catch(() => console.warn('Codex++ could not save a pause bookmark'));
      }
      // An access denial, overload or rate-limit response is a stop signal.
      // Do not schedule a login, retry the message or probe another account.
      if (signal) {
        limitedThread = null;
        if (account === selected)
          call('service-pause', account, selectedIdentity, signal).catch(() => {});
        return;
      }
      if (threadId === activeThread) limitedThread = threadId;
      call('mark-failed', account).catch(() => {});
    }
  }
  // A quota notification can precede the acknowledgement of turn/start.
  // Wait for both the terminal notification and the outer RPC to settle.
  function prepareAfterLimit() {
    if (!limitedThread || busy()) return;
    setImmediate(() => {
      if (!limitedThread || busy()) return;
      const target = limitedThread;
      limitedThread = null;
      if (target === activeThread) serial(() => activate(target, true)).catch(() => {});
    });
  }
  // Reserve the identity synchronously, including while resolving routing and
  // delivering the response. A login may otherwise slip in during an await.
  function protect(request) {
    return async (...args) => {
      if (switching) throw Error('Подписка переключается. Дождитесь открытия чата.');
      pendingRequests++;
      try {
        return await request(...args);
      } finally {
        pendingRequests--;
        prepareAfterLimit();
      }
    };
  }
  function install(m) {
    const durable = m.hostId === 'durable';
    if ((!durable && m.hostId !== 'local') || !m.requestClient) return;
    if (durable) durableManager = m;
    else manager = m;
    const client = m.requestClient;
    if (client.__cxpInstalled) return;
    client.__cxpInstalled = true;
    // A single renderer RPC can span multiple transport calls, with awaits
    // between thread/start and the first turn/start (including prewarming).
    for (const name of [
      'startConversation', 'prewarmConversation', 'resumeConversation', 'resumeThread',
      'forkConversationFromLatest', 'forkConversationFromTurn', 'startTurn', 'startEmptyTurn',
      'sendFollowUpMessage', 'editLastUserTurn', 'steerTurn',
    ]) {
      if (typeof m[name] === 'function') m[name] = protect(m[name].bind(m));
    }
    const original = client.sendRequest.bind(client);
    for (const name of ['prewarmThreadStart', 'sendAppServerExtensionRequest']) {
      if (typeof client[name] === 'function') client[name] = protect(client[name].bind(client));
    }
    m.addNotificationCallback(['turn/completed', 'turn/failed', 'turn/started', 'error'], (n) => {
      const p = n.params || {};
      const id = p.threadId;
      if (!id || m.disposed || m !== (durable ? durableManager : manager) || (durable && !isDot(id))) return;
      const live = localTurns.get(id);
      const turnId = p.turn?.id ?? p.turnId;
      if (live?.id && turnId && live.id !== turnId) return;
      if (n.method === 'error') {
        // A transient failure may be followed by a successful server retry.
        if (live && !p.willRetry) live.error = { turnId, value: p.error };
        return;
      }
      if (n.method === 'turn/started') {
        if (live && turnId) live.id = turnId;
        running.add(id);
        return;
      }
      const failed = n.method === 'turn/failed' || p.turn?.status === 'failed' ||
        (!p.turn?.status && p.turn?.error);
      if (failed) {
        const error = p.turn?.error ?? p.error;
        const prior = live?.error?.turnId === (turnId || live?.id) ? live?.error?.value : null;
        // The error event can carry HTTP details omitted by turn/completed.
        const cause = guard.classify(error) ? error : guard.classify(prior) ? prior :
          isUsageLimitError(error) ? error : prior;
        noteUsageFailure(id, turnId || live?.id, cause);
      }
      running.delete(id);
      localTurns.delete(id);
      prepareAfterLimit();
    });
    const routed = protect(async (method, params, ...rest) => {
      const thread = params?.threadId;
      if (loginUnconfirmed && (method === 'turn/start' || method === 'thread/startAeon'))
        throw Error('Смена подписки не подтверждена. Выберите аккаунт заново в меню Codex++.');
      if (method === 'thread/startAeon' || aeon(params) || isDot(thread)) {
        if (m.disposed || m !== (durable ? durableManager : manager))
          throw Error('Переоткройте Dot после смены подписки.');
        const owner = dots.get(thread);
        if (owner && owner !== selected)
          throw Error('Откройте Dot в аккаунте, в котором он был создан.');
        const starting = method === 'turn/start' && thread && !running.has(thread);
        if (starting) running.add(thread);
        try {
          const result = await original(method, params, ...rest);
          const id = result?.thread?.id ?? thread;
          if (id && !dots.has(id)) dots.set(id, selected);
          return result;
        } catch (error) {
          if (starting) running.delete(thread);
          throw error;
        }
      }
      if (durable) return original(method, params, ...rest);
      if (method === 'model/list') {
        const r = await original(method, params, ...rest);
        const extra = await call('catalog').catch(() => []);
        return !extra?.length || !r?.data
          ? r
          : { ...r, data: [...r.data, ...extra.filter((row) => !r.data.some((m) => m.model === row.model))] };
      }
      if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
        let model = params?.model ?? params?.config?.model;
        if (!model && thread) model = (await call('route', thread))?.modelId;
        if (model?.startsWith('cxp/')) {
          const prepared = await call('prepare-provider', model, method === 'thread/resume' ? thread : null);
          const result = await original(
            method,
            {
              ...params,
              model,
              modelProvider: prepared.modelProvider,
              config: { ...params.config, ...prepared.config },
            },
            ...rest,
          );
          if (result.thread?.id) await call('bind', prepared.ticket, result.thread.id);
          return result;
        }
        // A prewarmed thread can also skip this path entirely. Record the
        // account that actually accepts the first turn, never a predicted one.
        return original(method, params, ...rest);
      }
      if (method !== 'turn/start' || !thread || params.model?.startsWith('cxp/') ||
          (await call('route', thread)))
        return original(method, params, ...rest);
      let chosen = null;
      let previousOwner = null;
      let learnOwner = false;
      let live;
      await serial(async () => {
        // A clean installation can finish its first native login after the
        // stdio connection is established. Observe it without initiating a login.
        if (!selected && !loginUnconfirmed) {
          const view = await call('view');
          if (view.activeAccountId === 'native') await bindNative(connection, view);
        }
        const resolved = await call('resolve', { threadId: thread, refresh: true, current: selected, identity: selectedIdentity });
        if (m !== manager || m.disposed) throw Error('Переоткройте чат после смены подписки.');
        if (resolved?.source === 'damaged')
          throw Error('Не удалось прочитать настройки аккаунтов. Отправка остановлена.');
        if (resolved?.source === 'changed')
          throw Error('Данные входа изменились. Выберите аккаунт заново в меню Codex++.');
        if (resolved?.source === 'restricted')
          throw Error('Сервис ограничил использование подписки. Проверьте доступ и лимиты расходов.');
        if (resolved?.source === 'paused') {
          if (resolved.pause.kind === 'reauth') throw Error('Сессия истекла. Войдите в аккаунт заново.');
          if (resolved.pause.kind === 'denied') throw Error('Сервис ограничил доступ. Проверьте статус аккаунта.');
          throw Error('Сервис приостановил запросы. Время следующей попытки указано в меню «Аккаунты».');
        }
        if (resolved?.source === 'locked')
          throw Error('Закреплённая подписка недоступна. Выберите аккаунт в заголовке чата или снимите закрепление.');
        if (resolved?.source === 'empty')
          throw Error('В пуле нет доступных подписок. Проверьте лимиты и вход в аккаунты.');
        const id = resolved?.accountId;
        if (id && id !== selected) {
          if (running.size) throw Error('Another account has an active turn');
          if (resolved.source === 'pin')
            throw Error('В заголовке чата выберите закреплённую подписку или снимите закрепление через Automatic.');
          if (resolved.source !== 'manual') {
            // A quota update raced the composer. Change identity only after
            // this RPC unwinds. Never replay a message or its attachments.
            activeThread = limitedThread = thread;
            throw Error('Пул готовит другую подписку. Повторите отправку после переключения.');
          }
          throw Error('Для чата нужна другая подписка. Дождитесь открытия чата.');
        }
        activeThread = thread;
        chosen = id;
        previousOwner = resolved?.owner ?? null;
        learnOwner = Boolean(chosen && !['manual', 'pin'].includes(resolved?.source) && (resolved?.reassign || !previousOwner));
        running.add(thread);
        live = { account: chosen || selected, identity: selectedIdentity, pauseKey: resolved?.pauseKey };
        localTurns.set(thread, live);
      });
      let result;
      try {
        result = await original(method, params, ...rest);
      } catch (e) {
        if (localTurns.get(thread) === live) {
          noteUsageFailure(thread, null, e);
          running.delete(thread);
          localTurns.delete(thread);
        }
        throw e;
      }
      if (result?.turn?.id) live.id = result.turn.id;
      // A late start acknowledgement must not erase a newer pause.
      if (live.pauseKey) await call('accepted-turn', thread, live.pauseKey).catch(() => {});
      if (learnOwner && chosen) {
        try {
          await call('learn', thread, chosen, previousOwner);
        } catch {}
      }
      return result;
    });
    client.sendRequest = (method, ...args) =>
      ['thread/start', 'thread/startAeon', 'thread/resume', 'thread/fork', 'turn/start',
        'turn/addUserMessage', 'turn/steer', 'model/list'].includes(method)
        ? routed(method, ...args)
        : original(method, ...args);
  }
  return { attachPort, connect, install, refresh: (params) => call('refresh', params) };
}
module.exports = { attach, register, utility };
