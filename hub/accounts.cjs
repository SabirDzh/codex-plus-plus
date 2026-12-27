const path = require("node:path");

const store = require("./store.cjs");
const tokens = require("./tokens.cjs");
const native = require("./native.cjs");

function backupPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(store.userDataDir(), `auth-backup-${stamp}.json`);
}

// options.transient: move the engine only; the default (preferred) account,
// which new chats and the profile menu use, stays where the user put it.
async function activate(accountId, options = {}) {
  if (options.commit) {
    const account = store.findAccount(accountId);
    if (!account || (options.expectedAccountId !== undefined && options.expectedAccountId !== account.accountId))
      return { ok: false, error: "account changed" };
    store.setActive(accountId, !options.transient);
    return { ok: true, view: store.publicView() };
  }
  const credentials = await tokens.credentialsFor(accountId);
  if (!credentials) return { ok: false, error: "no valid token for this account" };
  // The renderer commits only after the engine acknowledges account/login/start.
  if (options.prepare) return { ok: true, credentials, view: store.publicView() };
  store.setActive(accountId, !options.transient);
  return { ok: true, credentials, view: store.publicView() };
}

async function logoutPlan(accountId) {
  if (!store.findAccount(accountId)) return { ok: false, error: "account not found" };

  if (store.activeAccountId() !== accountId) {
    return { ok: true, next: null, credentials: null, signOut: false };
  }

  // A chat can temporarily run under a different account. Leaving it should
  // return to the user's chosen default, not the first entry in list order.
  const data = store.read();
  const remaining = store.accounts(data).filter(account => account.id !== accountId);
  const next = remaining.find(account => account.id === data.defaultAccountId) ?? remaining[0] ?? null;
  if (!next) return { ok: true, next: null, credentials: null, signOut: true };

  const credentials = await tokens.credentialsFor(next.id);
  if (!credentials) return { ok: false, error: `no valid token for ${next.label}` };
  return { ok: true, next: next.id, credentials, signOut: false };
}

function logoutCommit(accountId, nextId) {
  const data = store.read();
  const list = store.accounts(data);
  const account = list.find(entry => entry.id === accountId);
  // Some hosts have already signed out by the time the UI acknowledges it.
  // Forget only explicit references to that native slot; don't create a file
  // (or archive anything) for an already clean, signed-out installation.
  if (!account && (accountId !== native.NATIVE_ID ||
      !(data.activeAccountId === accountId || data.defaultAccountId === accountId ||
        Object.keys(data.native).length > 0 || Object.values(data.assignments).includes(accountId)))) {
    return store.publicView();
  }
  if (nextId != null) {
    const active = data.activeAccountId ?? store.activeAccountId(data);
    if (nextId === accountId || !list.some(entry => entry.id === nextId) ||
        (active != null && active !== accountId && active !== nextId)) {
      throw new Error("Account list changed. Please select the account again.");
    }
  }
  if (account?.native && !native.archive(backupPath())) {
    throw new Error("The native account could not be signed out.");
  }
  store.removeAccount(accountId, nextId);
  return store.publicView();
}

module.exports = { activate, logoutPlan, logoutCommit };
