const store = require("./store.cjs");
const tokens = require("./tokens.cjs");
const probe = require("./probe.cjs");
const { emptyUsage, usageWindowsForAccount } = require("./rate-limits.cjs");
const guard = require("./request-guard.cjs");

const STALE_MS = 60_000;

let inFlight = null;

function stale(account, force) {
  if (account.disabled || account.enabled === false || guard.active(account) || account.probeAfter > Date.now()) return false;
  if (force || !account.usageAt || Date.now() - account.usageAt >= STALE_MS) return true;
  const { fiveHour, weekly, other } = usageWindowsForAccount(account);
  return [fiveHour, weekly, ...other].some(window => window?.usedPercent >= 100 &&
    window.resetAt > account.usageAt && window.resetAt <= Date.now());
}

async function collect(force) {
  const targets = store.accounts().filter((account) => stale(account, force));
  if (targets.length === 0) return store.publicView();

  const credentials = [];
  const baselines = new Map();
  for (const account of targets) {
    try {
      const accessToken = await tokens.accessTokenFor(account);
      if (!accessToken || !account.accountId) throw new Error('Missing account credentials');
      const current = store.findAccount(account.id);
      if (!current || current.accountId !== account.accountId || guard.active(current) ||
          (current.accessToken && current.accessToken !== accessToken)) continue;
      baselines.set(account.id, current);
      credentials.push({
        id: account.id,
        accessToken,
        accountId: account.accountId,
        planType: account.planType ?? null
      });
    } catch (error) {
      if (guard.active(store.findAccount(account.id))) continue;
      const signal = guard.classify(error);
      if (signal && store.pauseRequests(account, signal)) continue;
      // One expired/revoked subscription must not freeze every other account.
      // Do not keep presenting its old quota as a current measurement.
      store.updateAccount(account.id, {
        ...emptyUsage(), usageAt: Date.now(), sessionUnavailable: true,
        usageError: 'Unable to refresh this account session. Sign in again.'
      }, account.accountId, account);
    }
  }

  if (!credentials.length) return store.publicView();
  const skipped = new Set();
  const results = await probe.readUsage(credentials, {
    shouldProbe({ id, accountId, accessToken }) {
      const current = store.findAccount(id);
      if (current && !guard.active(current) && current.accountId === accountId && current.accessToken === accessToken) return true;
      skipped.add(id);
      return false;
    },
    onFailure({ id }, signal) {
      // Other workers may still be waiting for their own network timeout.
      store.pauseRequests(baselines.get(id), signal);
    },
  }).catch(() => new Map());
  for (const { id, accountId } of credentials) {
    if (skipped.has(id)) continue;
    const account = baselines.get(id);
    const current = store.findAccount(id);
    if (!current || guard.active(current)) continue;
    const result = results.get(id);
    if (result?.failure) {
      store.pauseRequests(account, result.failure);
      continue;
    }
    if (!result) {
      // Do not turn a known exhausted window into apparent capacity on a
      // timeout. Preserve the last measurement and label it as stale.
      const failures = Math.min(6, (account.probeFailures || 0) + 1);
      store.updateAccount(id, { probeFailures: failures, probeAfter: guard.backoff(failures),
        usageError: 'Unable to fetch usage. Try again.' }, accountId, account);
      continue;
    }
    store.updateAccount(id, { ...result, usageError: null, sessionUnavailable: false,
      probeFailures: 0, probeAfter: null, requestPause: null }, accountId, account);
  }

  return store.publicView();
}

async function refreshAll({ force = false } = {}) {
  if (!inFlight) {
    inFlight = collect(force).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

module.exports = { refreshAll };
