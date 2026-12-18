// Owl hosts the local AppServerManager in a separate Electron utility process.
// The port is sent directly to that process. There is no listening network port.
'use strict';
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

let callHost;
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
  async function refreshUsage(force) {
    try {
      await bounded(usage.refreshAll({ force: force === true }), USAGE_WAIT_MS);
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
  function hasElapsedReset(accounts) {
    const now = Date.now();
    return accounts.some((account) => {
      const windows = routing.usageForAccount(account);
      return [windows.fiveHour, windows.weekly, ...(windows.other || [])].some(
        (window) =>
          window &&
          typeof window.usedPercent === 'number' &&
          window.usedPercent >= 100 &&
          window.resetAt &&
          window.resetAt <= now,
      );
    });
  }
  const invoke = endpoint(port1, async (op, a, b, c) => {
    switch (op) {
      case 'view':
        return store.publicView();
      case 'target': {
        const v = store.publicView();
        const pinned = a ? routing.ownerOf(a) : null;
        const preferred = v.defaultAccountId || v.accounts[0]?.id;
        if (!a && routing.read().autoRoute !== false && v.accounts.length > 1) {
          return (
            routing.chooseAccount(store.accounts(), null, routing.read().learnedIneligible)?.accountId ??
            preferred
          );
        }
        return pinned || preferred;
      }
      case 'resolve': {
        const opts = a && typeof a === 'object' ? a : { threadId: a ?? null };
        const threadId = typeof opts.threadId === 'string' && opts.threadId ? opts.threadId : null;
        let accounts = store.accounts();
        pruneTransientFailed(accounts);
        const owner = threadId ? routing.ownerOf(threadId) : null;
        if (opts.refresh !== false) {
          await refreshUsage(false);
          accounts = store.accounts();
          pruneTransientFailed(accounts);
          if (hasElapsedReset(accounts)) {
            await refreshUsage(true);
            accounts = store.accounts();
            pruneTransientFailed(accounts);
          }
        }
        const excluded = new Set(Array.isArray(opts.exclude) ? opts.exclude : []);
        for (const id of transientFailed.keys()) excluded.add(id);
        const learned = routing.read().learnedIneligible;
        const auto = routing.read().autoRoute !== false;
        const ownerAccount = owner ? accounts.find((account) => account.id === owner) : null;
        const ownerAvailable =
          !!ownerAccount &&
          !excluded.has(owner) &&
          routing.isEligible(ownerAccount, learned) &&
          !routing.usageForAccount(ownerAccount).exhausted;
        if (auto) {
          if (ownerAvailable) return { accountId: owner, owner, source: 'owner', reassign: false };
          let pick = routing.chooseAccount(accounts, excluded, learned);
          if (!pick && opts.refresh !== false) {
            await refreshUsage(true);
            accounts = store.accounts();
            pruneTransientFailed(accounts);
            for (const id of transientFailed.keys()) excluded.add(id);
            pick = routing.chooseAccount(accounts, excluded, learned);
          }
          if (pick) {
            return {
              accountId: pick.accountId,
              owner,
              source: owner ? 'failover' : threadId ? 'route' : 'new',
              reassign: owner !== pick.accountId,
            };
          }
        } else if (ownerAccount && !excluded.has(owner)) {
          return { accountId: owner, owner, source: 'owner', reassign: false };
        }
        const v = store.publicView();
        const fallback = (ownerAccount ? owner : null) || v.defaultAccountId || v.accounts[0]?.id || null;
        return { accountId: fallback, owner, source: 'fallback', reassign: false };
      }
      case 'mark-failed':
        if (a) {
          transientFailed.set(a, Date.now());
          refreshUsage(true);
        }
        return true;
      case 'learn':
        if (a && b && (!routing.ownerOf(a) || (c === true && routing.read().autoRoute !== false))) {
          routing.learnThreadOwner(a, b);
        }
        return true;
      case 'prepare':
        return accounts.activate(a, { prepare: true });
      case 'commit':
        return accounts.activate(a, { commit: true, transient: b === true });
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
    if (callHost === invoke) callHost = null;
    port1.close();
  });
  child.postMessage({ type: 'codexpp:attach' }, [port2]);
}
function register() {
  const electron = require('electron');
  const { ipcMain } = electron;
  require('./profile-menu-submenu.cjs').install(electron);
  ipcMain.handle('codexpp:owl', async (e, op, id) => {
    if (e.senderFrame !== e.sender.mainFrame || !e.senderFrame.url.startsWith('app://-/'))
      throw Error('Unexpected origin');
    if (!callHost) return null;
    if (op === 'status') return callHost('status');
    if (op === 'activate-thread') {
      const threadId = typeof id === 'string' && id ? id : null;
      if (threadId && !/^[a-f0-9-]{36}$/i.test(threadId)) throw Error('Invalid thread');
      return callHost('activate-thread', threadId);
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
    queue = Promise.resolve();
  const running = new Set();
  const activeAccounts = new Map();
  const failureKeys = new Set();
  let activeThread = null;
  const ready = new Promise((resolve) => {
    main = resolve;
  });
  const call = async (...args) => (await ready)(...args);
  function serial(fn) {
    const result = queue.then(fn, fn);
    queue = result.catch(() => {});
    return result;
  }
  async function select(id, transient = true) {
    if (!connection || !id) throw Error('No active connection');
    const view = await call('view');
    const current = view.accounts.find((a) => a.id === id);
    if (!current) throw Error('Choose an available account in the Codex++ menu');
    if (selected !== id) {
      if (running.size) throw Error('Another account has an active turn');
      const result = await call('prepare', id);
      if (!result?.ok) throw Error('Sign in again via the Codex++ menu');
      const response = await connection.sendAppServerRequest('account/login/start', {
        type: 'chatgptAuthTokens',
        ...result.credentials,
      });
      if (response?.type !== 'chatgptAuthTokens') throw Error('Unexpected engine login response');
      selected = id;
    }
    if (view.activeAccountId !== id || (!transient && view.defaultAccountId !== id)) {
      const result = await call('commit', id, transient);
      if (!result?.ok) throw Error('Could not save this account selection');
      return result.view;
    }
    return view;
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
          case 'select':
            return serial(() => select(id, false));
          case 'activate-thread': {
            activeThread = typeof id === 'string' && id ? id : null;
            const target = activeThread;
            return serial(async () => {
              if (!connection) return { ok: false, pending: true, accountId: null };
              if (running.size) return { ok: false, busy: true, accountId: null };
              let want = null;
              if (target) {
                try {
                  const resolved = await call('resolve', { threadId: target, refresh: false });
                  want = resolved?.accountId ?? null;
                } catch {}
              }
              if (!want) {
                const v = await call('view');
                want = v.defaultAccountId ?? v.accounts[0]?.id ?? null;
              }
              if (!want) return { ok: false, accountId: null };
              try {
                await select(want, true);
                return { ok: true, accountId: want };
              } catch (e) {
                return { ok: false, accountId: null, error: String(e?.message || e) };
              }
            });
          }
          case 'logout':
            return serial(async () => {
              if (running.size) throw Error('Wait for the running turn');
              await connection.sendAppServerRequest('account/logout');
              selected = null;
              return true;
            });
          default:
            throw Error('Unsupported action');
        }
      }),
    );
  }
  function connect(c) {
    // Newer Codex releases open both the local stdio app-server and a
    // long-lived WebSocket app-server whose host kind is also "local".
    // Account switching must always talk to the stdio engine that owns the
    // conversation; binding the durable socket rejects account/login/start.
    if (!c.isLocalAppServerConnection()) return;
    if (c.hostId !== 'local' || c.options?.transport?.kind !== 'stdio') return;
    connection = c;
    selected = null;
    // The local engine already loads the imported native session on startup.
    // Re-apply only a different default, and only after the engine is ready.
    serial(async () => {
      const v = await call('view');
      if (c !== connection) return;
      const id = v.defaultAccountId ?? v.activeAccountId;
      if (!id) return;
      if (id === 'native') {
        const data = await c.sendAppServerRequest('account/read', { refreshToken: false });
        if (c === connection && data?.account?.type === 'chatgpt') selected = 'native';
      } else await select(id);
    }).catch(() => console.warn('Codex++ account restoration unavailable'));
  }
  function isUsageLimitError(error) {
    if (!error) return false;
    const info = error.codexErrorInfo ?? error.errorInfo ?? error.codex_error_info ?? '';
    const infoText = typeof info === 'string' ? info : JSON.stringify(info ?? '');
    const message = typeof error.message === 'string' ? error.message : '';
    return /usageLimitExceeded|usage_limit_exceeded|usage limit|quota/i.test(`${infoText} ${message}`);
  }
  function noteUsageFailure(threadId, turnId, error) {
    if (!threadId || !isUsageLimitError(error)) return;
    if (turnId) {
      const key = `${threadId}:${turnId}`;
      if (failureKeys.has(key)) return;
      failureKeys.add(key);
      if (failureKeys.size > 200) {
        const oldest = failureKeys.values().next().value;
        if (oldest) failureKeys.delete(oldest);
      }
    }
    const account = activeAccounts.get(threadId) || selected;
    if (account) call('mark-failed', account).catch(() => {});
  }
  function install(m) {
    if (m.hostId !== 'local' || !m.requestClient) return;
    manager = m;
    const client = m.requestClient;
    if (client.__cxpInstalled) return;
    client.__cxpInstalled = true;
    const original = client.sendRequest.bind(client);
    m.addNotificationCallback(['turn/completed', 'turn/failed', 'turn/started', 'error'], (n) => {
      const p = n.params || {};
      const id = p.threadId;
      if (n.method === 'error') {
        if (id && !p.willRetry) noteUsageFailure(id, p.turnId, p.error);
        return;
      }
      if (!id) return;
      if (n.method === 'turn/started') {
        running.add(id);
        return;
      }
      if (n.method === 'turn/completed') {
        const turn = p.turn || {};
        if (turn.error) noteUsageFailure(id, turn.id, turn.error);
      } else if (n.method === 'turn/failed') {
        noteUsageFailure(id, p.turnId ?? p.turn?.id, p.error ?? p.turn?.error);
      }
      running.delete(id);
      activeAccounts.delete(id);
      if (!running.size)
        serial(async () => {
          if (running.size) return;
          let want = null;
          if (activeThread) {
            try {
              const resolved = await call('resolve', { threadId: activeThread, refresh: false });
              want = resolved?.accountId ?? null;
            } catch {}
          }
          if (!want) {
            const v = await call('view');
            want = v.defaultAccountId ?? v.accounts[0]?.id ?? null;
          }
          if (!running.size && want && selected !== want) await select(want, true);
        }).catch(() => {});
    });
    client.sendRequest = async (method, params, ...rest) => {
      if (method === 'model/list') {
        const r = await original(method, params, ...rest);
        const extra = await call('catalog').catch(() => []);
        return !extra?.length || !r?.data
          ? r
          : { ...r, data: [...r.data, ...extra.filter((row) => !r.data.some((m) => m.model === row.model))] };
      }
      const thread = params?.threadId;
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
        if (method === 'thread/start') {
          let account = null;
          await serial(async () => {
            try {
              const resolved = await call('resolve', { threadId: null, refresh: true });
              if (resolved?.accountId) await select(resolved.accountId, true);
              account = selected || resolved?.accountId || null;
            } catch {
              account = selected;
            }
          });
          const result = await original(method, params, ...rest);
          if (result.thread?.id && account) {
            try {
              await call('learn', result.thread.id, account);
            } catch {}
          }
          return result;
        }
        if (method === 'thread/resume') {
          const options = rest[0] && typeof rest[0] === 'object' ? rest[0] : {};
          const background = options.source === 'thread_hydration' && options.priority === 'background';
          if (background) return original(method, params, ...rest);
          let chosen = null;
          let previousOwner = null;
          let reassign = false;
          let resolvedSource = null;
          let routed = false;
          await serial(async () => {
            if (running.size) return;
            try {
              const resolved = await call('resolve', { threadId: thread, refresh: false });
              chosen = resolved?.accountId || null;
              previousOwner = resolved?.owner ?? null;
              reassign = resolved?.reassign === true;
              resolvedSource = resolved?.source ?? null;
              if (chosen) {
                await select(chosen, true);
                routed = true;
              }
            } catch {
              routed = false;
            }
          });
          const result = await original(method, params, ...rest);
          const targetId = result.thread?.id || thread;
          if (
            targetId &&
            routed &&
            chosen &&
            resolvedSource !== 'fallback' &&
            (reassign || !previousOwner)
          ) {
            try {
              await call('learn', targetId, chosen, reassign);
            } catch {}
          }
          return result;
        }
        if (method === 'thread/fork') {
          let chosen = null;
          await serial(async () => {
            try {
              const resolved = await call('resolve', { threadId: thread || null, refresh: true });
              if (resolved?.accountId) {
                await select(resolved.accountId, true);
                chosen = resolved.accountId;
              }
            } catch {}
          });
          const result = await original(method, params, ...rest);
          const account = chosen || selected;
          if (result.thread?.id && account) {
            try {
              await call('learn', result.thread.id, account);
            } catch {}
          }
          return result;
        }
      }
      if (method !== 'turn/start' || !thread || params.model?.startsWith('cxp/'))
        return original(method, params, ...rest);
      let chosen = null;
      let reassign = false;
      let learnOwner = false;
      await serial(async () => {
        activeThread = thread;
        const resolved = await call('resolve', { threadId: thread, refresh: true });
        const id = resolved?.accountId;
        reassign = resolved?.reassign === true;
        if (id) {
          await select(id, true);
          chosen = id;
        }
        learnOwner = Boolean(chosen && (reassign || !resolved?.owner));
        running.add(thread);
        activeAccounts.set(thread, chosen || selected || null);
      });
      let result;
      try {
        result = await original(method, params, ...rest);
      } catch (e) {
        running.delete(thread);
        activeAccounts.delete(thread);
        throw e;
      }
      if (learnOwner && chosen) {
        try {
          await call('learn', thread, chosen, reassign);
        } catch {}
      }
      return result;
    };
  }
  return { attachPort, connect, install, refresh: (params) => call('refresh', params) };
}
module.exports = { attach, register, utility };
