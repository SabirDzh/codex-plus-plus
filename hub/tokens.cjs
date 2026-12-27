const store = require("./store.cjs");
const native = require("./native.cjs");
const { authClaims, decodeClaims } = require("./claims.cjs");
const guard = require("./request-guard.cjs");

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CLOCK_SKEW_MS = 60_000;

const inFlight = new Map();

async function exchange(refreshToken) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      scope: "openid profile email"
    })
  });
  if (!response.ok) {
    let signal = guard.classify(response);
    if (response.status === 400) {
      const body = await response.json().catch(() => null);
      signal = guard.classify({ code: body?.error?.code ?? body?.error });
    }
    throw Object.assign(Error("Could not refresh session"), { signal: signal ?? { kind: 'busy' } });
  }
  try { return await response.json(); }
  catch { throw Error("Invalid token response"); }
}

// Decode only to check continuity of the identity bound to a local slot.
// The service, not the client, authenticates the token.
function checkIdentity(account, token) {
  const claims = authClaims(token);
  const prior = authClaims(account.accessToken);
  if (!account.accountId || typeof token !== 'string' || !token ||
      claims.chatgpt_account_id !== account.accountId ||
      ['user_id', 'chatgpt_user_id'].some(key => prior[key] && prior[key] !== claims[key]))
    throw Error("Account identity changed. Sign in again.");
  return claims;
}

function sameSession(current, account) {
  return !!current && current.accountId === account.accountId &&
    current.accessToken === account.accessToken && current.refreshToken === account.refreshToken;
}

async function rotate(account) {
  const current = store.findAccount(account.id);
  if (!sameSession(current, account) || guard.active(current)) return null;
  if (account.accessToken) checkIdentity(account, account.accessToken);
  const data = await exchange(account.refreshToken);
  const claims = checkIdentity(account, data?.access_token);
  const exp = decodeClaims(data.access_token).exp;
  const expiresAt = Math.min(Date.now() + (data.expires_in ?? 3600) * 1000, (exp ?? Infinity) * 1000);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw Error("Expired token response");
  if (data.refresh_token != null && (typeof data.refresh_token !== 'string' || !data.refresh_token))
    throw Error("Invalid token response");
  const latest = store.findAccount(account.id);
  if (!sameSession(latest, account) || guard.active(latest)) return null;

  if (account.native) {
    return native.writeTokens({
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? account.refreshToken
    }, account);
  }

  return store.updateAccount(account.id, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? account.refreshToken,
    expiresAt,
    planType: claims.chatgpt_plan_type ?? account.planType ?? null
  }, account.accountId, account);
}

function refreshAccount(account) {
  if (!account?.refreshToken || guard.active(account)) return Promise.resolve(null);
  const pending = inFlight.get(account.id);
  if (pending && sameSession(pending.account, account)) return pending.promise;
  const entry = { account: { ...account } };
  entry.promise = rotate(entry.account).catch(error => {
    if (error.signal) store.pauseRequests(entry.account, error.signal);
    else if (['TimeoutError', 'AbortError', 'TypeError'].includes(error.name))
      store.pauseRequests(entry.account, { kind: 'busy' });
    throw error;
  }).finally(() => {
    if (inFlight.get(account.id) === entry) inFlight.delete(account.id);
  });
  inFlight.set(account.id, entry);
  return entry.promise;
}

function selectAccount(data, hostId, params) {
  const list = store.accounts(data);

  const assigned = data.assignments?.[hostId];
  const target = assigned ?? store.activeAccountId(data);
  const account = list.find(a => a.id === target);
  const previous = params?.previousAccountId;
  if (!account || (previous != null && account.accountId !== previous)) return null;
  return account;
}

function asResponse(account) {
  if (!account?.accessToken || !account.accountId) return null;
  return {
    accessToken: account.accessToken,
    chatgptAccountId: account.accountId,
    chatgptPlanType: account.planType ?? null
  };
}

async function fresh(account) {
  if (guard.active(account) || guard.active(store.findAccount(account.id))) return null;
  const expiry = Math.min(account.expiresAt, (decodeClaims(account.accessToken).exp ?? Infinity) * 1000);
  if (account.accessToken && expiry - CLOCK_SKEW_MS > Date.now()) {
    checkIdentity(account, account.accessToken);
    return sameSession(store.findAccount(account.id), account) ? account : null;
  }
  return refreshAccount(account);
}

async function accessTokenFor(account) {
  if (!account?.refreshToken && !account?.accessToken) return null;
  return (await fresh(account))?.accessToken ?? null;
}

async function credentialsFor(accountId) {
  const account = store.findAccount(accountId);
  if (!account) return null;
  return asResponse(await fresh(account));
}

async function tokenForHost(hostId, params) {
  const account = selectAccount(store.read(), hostId, params);
  if (!account) return null;
  const result = await fresh(account);
  const current = selectAccount(store.read(), hostId, params);
  if (!result || current?.id !== account.id || !sameSession(current, result)) return null;
  return asResponse(result);
}

module.exports = { tokenForHost, refreshAccount, accessTokenFor, credentialsFor };
