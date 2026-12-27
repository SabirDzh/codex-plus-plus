const ipcMain = require("./trusted-ipc.cjs").restrict(require("electron").ipcMain);
const store = require("./store.cjs");
const tokens = require("./tokens.cjs");
const login = require("./login.cjs");
const usage = require("./usage.cjs");
const accounts = require("./accounts.cjs");
const profile = require("./profile.cjs");
const routing = require("./routing.cjs");
const requestGuard = require("./request-guard.cjs");
require("./provider-main.cjs");

function guard(label, handler) {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (err) {
      console.error(`==> codexpp ${label}:`, err.message);
      return { ok: false, error: err.message };
    }
  };
}

ipcMain.handle("codexpp:auth-refresh", async (_event, hostId, params) => {
  try {
    return await tokens.tokenForHost(hostId, params);
  } catch (err) {
    console.error("==> codexpp token refresh failed");
    return null;
  }
});

ipcMain.on("codexpp:accounts-sync", (event) => {
  event.returnValue = store.publicView();
});

ipcMain.handle("codexpp:refresh-usage", async (_event, force) => {
  try {
    return await usage.refreshAll({ force: force === true });
  } catch (err) {
    console.error("==> codexpp usage refresh failed:", err.message);
    return store.publicView();
  }
});

ipcMain.handle(
  "codexpp:activate",
  guard("failed to activate account", (_event, accountId, options) => accounts.activate(accountId, options && typeof options === "object" ? { transient: options.transient === true, prepare: options.prepare === true, commit: options.commit === true } : {}))
);

ipcMain.handle(
  "codexpp:logout-plan",
  guard("failed to plan sign-out", (_event, accountId) => accounts.logoutPlan(accountId))
);

ipcMain.handle("codexpp:logout-commit", (_event, accountId, nextId) =>
  accounts.logoutCommit(accountId, nextId ?? null)
);

ipcMain.handle("codexpp:assign", (_event, hostId, accountId) => {
  if (!routing.validKey(hostId) || (accountId !== null && !store.findAccount(accountId)))
    throw Error("Invalid host or account");
  const data = store.read();
  if (accountId === null) delete data.assignments[hostId];
  else data.assignments[hostId] = accountId;
  store.write(data);
  return store.publicView();
});

ipcMain.handle("codexpp:add-account", async (_event, label) => {
  try {
    await login.addAccount(label);
    await usage.refreshAll({ force: true });
    return { ok: true, view: store.publicView() };
  } catch (err) {
    console.error("==> codexpp could not add account:", err.message);
    return { ok: false, error: err.message };
  }
});

const PROFILE_ENDPOINT = "https://chatgpt.com/backend-api/wham/profiles/me";
const PROFILE_STALE_MS = 60_000;
let cachedProfile = null;

function profileMembers(list) {
  // Order matters: the first member supplies the profile card's identity.
  // Never cache by credentials. A native slot can represent a new account.
  return JSON.stringify(list.map(account => [account.id, account.accountId ?? null]));
}

async function fetchCombinedProfile(force = false) {
  const accountList = store.accounts();
  const members = profileMembers(accountList);
  if (cachedProfile?.members !== members) cachedProfile = null;
  if (!force && cachedProfile && Date.now() - cachedProfile.at < PROFILE_STALE_MS) {
    return cachedProfile.profile;
  }

  if (accountList.length === 0) {
    return { partial: true, accounts: store.publicView().accounts };
  }

  const collected = [];
  let hasFailed = false;

  for (const acc of accountList) {
    try {
      const accessToken = await tokens.accessTokenFor(acc);
      if (!accessToken || !acc.accountId) {
        hasFailed = true;
        continue;
      }

      const headers = {
        Authorization: `Bearer ${accessToken}`,
        "ChatGPT-Account-ID": acc.accountId,
        "User-Agent": "Codex Subscription Router",
        Accept: "application/json"
      };

      const res = await fetch(PROFILE_ENDPOINT, { method: "GET", headers,
        redirect: "error", signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        store.pauseRequests(acc, requestGuard.classify(res));
        hasFailed = true;
        continue;
      }

      const data = await res.json();
      if (data && data.profile && data.stats) {
        collected.push(data);
      } else {
        hasFailed = true;
      }
    } catch (err) {
      console.error("==> codexpp profile fetch failed");
      hasFailed = true;
    }
  }

  // Membership may have changed while waiting for the individual responses.
  // Discard the whole old aggregate instead of returning or caching it.
  if (collected.length === 0 || profileMembers(store.accounts()) !== members) {
    return { partial: true, accounts: store.publicView().accounts };
  }

  const merged = profile.mergeProfiles(collected, { partial: hasFailed });
  cachedProfile = { members, at: Date.now(), profile: merged };
  return merged;
}

ipcMain.handle("codexpp:combined-profile", async (_event, force) => {
  try {
    return await fetchCombinedProfile(force === true);
  } catch (err) {
    console.error("==> codexpp combined profile failed:", err.message);
    return { partial: true, accounts: store.publicView().accounts };
  }
});

function routingView(data) {
  return {
    version: data.version ?? 1,
    threadOwner: data.manualPins,
    learnedIneligible: data.learnedIneligible ?? {},
    autoRoute: data.autoRoute !== false,
    activeAccountId: store.activeAccountId()
  };
}

ipcMain.on("codexpp:routing-view", (event) => {
  try {
    event.returnValue = routingView(routing.read());
  } catch (err) {
    console.error("==> codexpp routing-view error:", err.message);
    event.returnValue = { version: 1, threadOwner: {}, learnedIneligible: {}, autoRoute: false, activeAccountId: null };
  }
});

ipcMain.handle("codexpp:routing-set-auto", (_event, enabled) => {
  if (typeof enabled !== "boolean") throw Error("Expected a routing mode");
  return routingView(routing.setAutoRoute(enabled));
});

ipcMain.handle("codexpp:routing-learn-owner", (_event, threadId, accountId) => {
  const account = store.findAccount(accountId);
  if (!account?.accountId) throw Error("Unknown account");
  return routingView(routing.learnThreadOwner(threadId, accountId, false, account.accountId));
});

ipcMain.handle("codexpp:routing-forget-owner", (_event, threadId) => {
  return routingView(routing.forgetThreadOwner(threadId));
});

ipcMain.handle("codexpp:routing-suggest", async (_event, excluded) => {
  try {
    const list = store.accounts();
    const learned = routing.read().learnedIneligible;
    const choice = routing.chooseAccount(list, excluded, learned);
    if (!choice) return null;
    const account = store.publicView().accounts.find(a => a.id === choice.accountId);
    return account ? { accountId: account.id, account, reason: choice.reason } : null;
  } catch (err) {
    console.error("==> codexpp routing-suggest error:", err.message);
    return null;
  }
});

ipcMain.handle("codexpp:routing-mark-ineligible", (_event, accountId, reason) => {
  return routingView(routing.markIneligible(accountId, reason));
});

ipcMain.handle("codexpp:routing-clear-ineligible", (_event, accountId) => {
  return routingView(routing.clearIneligible(accountId));
});

// Owl restores the last selected identity over its private port. Clearing it
// here would undo a user selection or failover at every process restart.
// Usage is refreshed lazily (profile menu / turn routing), so startup does not
// spawn a second app-server and plugin sync while the UI is loading.

console.log("==> codexpp hub started");

ipcMain.handle("codexpp:add-account-device-code", async (_event, label, timeoutMs) => {
  try {
    await login.addAccountDeviceCode(label, timeoutMs);
    await usage.refreshAll({ force: true });
    return { ok: true, view: store.publicView() };
  } catch (err) {
    console.error("==> codexpp could not add account (device code):", err.message);
    return { ok: false, error: err.message };
  }
});

const resets = require("./resets.cjs");

ipcMain.handle("codexpp:reset-credits", async (_event, accountId, force) => {
  try {
    const data = await resets.creditsFor(accountId, { force: force === true });
    return { ok: true, data };
  } catch (err) {
    console.error("==> codexpp reset-credits failed:", err.message);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("codexpp:consume-reset", async (_event, accountId, creditId, redeemRequestId) => {
  try {
    const data = await resets.consumeCredit(accountId, creditId, redeemRequestId);
    return { ok: true, data };
  } catch (err) {
    console.error("==> codexpp consume-reset failed:", err.message);
    return { ok: false, error: err.message };
  }
});


const gateway = require("./gateway.cjs");

gateway.start()
  .then(({ baseUrl }) => console.log(`==> codexpp gateway on ${baseUrl}`))
  .catch((err) => console.error("==> codexpp gateway failed to start:", err.message));

const brokerSocket = require("./broker-socket.cjs");
const tunnel = require("./tunnel.cjs");

brokerSocket.start()
  .then(async ({ socketPath, instanceId }) => {
    console.log(`==> codexpp broker socket on ${socketPath}`);
    const started = await tunnel.start(socketPath, { expectedBrokerInstanceId: instanceId });
    console.log(started.ready
      ? `==> codexpp tunnel ready ${started.tunnelId ?? ""}`.trim()
      : `==> codexpp tunnel not started: ${started.reason}`);
  })
  .catch((err) => console.error("==> codexpp broker socket failed to start:", err.message));

const electronApp = require("electron").app;
let shutdownStarted = false;
electronApp.on("before-quit", (event) => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  event.preventDefault();
  const tunnelStopped = tunnel.stop();
  require("./turn-broker.cjs").endAll("the Codex++ application is shutting down");
  Promise.allSettled([tunnelStopped, gateway.stop(), brokerSocket.stop()]).finally(() => electronApp.quit());
});

ipcMain.on("codexpp:gateway-route", (event) => {
  event.returnValue = gateway.routeInfo();
});

const webSession = require("./web-session.cjs");
ipcMain.handle('codexpp:web-cancel', guard('failed to cancel the Web turn', (event, threadId, turnId) => {
  if (!event.sender?.getURL?.().startsWith('app://-/') || typeof threadId !== 'string' || threadId.length > 128
    || typeof turnId !== 'string' || turnId.length > 128) throw new Error('Invalid local Web cancellation');
  const broker = require('./turn-broker.cjs');
  let cancelled = false;
  for (const turn of broker.activeForThread(threadId)) if (turn.turnId === turnId) { broker.end(turn.key, 'the user cancelled the native turn'); cancelled = true; }
  const checkpointCancelled = require('./web-compaction.cjs').cancelThread(threadId, turnId);
  return { cancelled: webSession.cancelThread(threadId, turnId) || checkpointCancelled || cancelled };
}));

ipcMain.handle("codexpp:web-open", guard("failed to open the ChatGPT window", async (_event, options) => {
  webSession.open(options ?? {});
  return { ok: true };
}));

ipcMain.handle("codexpp:web-status", guard("failed to read the ChatGPT window", () => webSession.status()));

ipcMain.handle("codexpp:web-close", guard("failed to close the ChatGPT window", () => {
  webSession.close();
  return { ok: true };
}));

ipcMain.handle("codexpp:web-effort", guard("failed to read the ChatGPT effort control", () =>
  webSession.effortTrigger()));
