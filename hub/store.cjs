const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const native = require("./native.cjs");
const { writePrivateJSON } = require("./private-json.cjs");
const guard = require("./request-guard.cjs");
const { weightFor } = require("./weights.cjs");
const { usageWindowsForAccount } = require("./rate-limits.cjs");

function defaultDataDir() {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "CodexPP");
  }
  return path.join(os.homedir(), "Library", "Application Support", "CodexPP");
}

function userDataDir() {
  if (process.env.USER_DATA_DIR) return process.env.USER_DATA_DIR;
  try {
    return require("electron").app.getPath("userData");
  } catch {
    return defaultDataDir();
  }
}

function storePath() {
  return path.join(userDataDir(), "accounts.json");
}

function emptyStore() {
  return { version: 1, accounts: [], assignments: {}, defaultAccountId: null, activeAccountId: null, native: {} };
}

function storageError() {
  // A JSON parser error can quote part of the private account file.
  const error = new Error("Cannot read the account list. Its existing contents have not been changed.");
  error.code = "CODEXPP_ACCOUNT_STORE_UNREADABLE";
  return error;
}

function read() {
  let bytes;
  try {
    bytes = fs.readFileSync(storePath(), "utf8");
  } catch (error) {
    // Only a missing file is a first launch. A corrupt or inaccessible file
    // must not be silently replaced by the next ordinary selection.
    if (error.code === "ENOENT") return emptyStore();
    throw storageError();
  }
  let data;
  let encrypted = false;
  try {
    data = JSON.parse(bytes);
    if (data?.version === 2) {
      // Older versions reject v2 instead of replacing a locked list with an
      // empty one. The type inside the authenticated payload binds its purpose.
      const vault = require("./provider-secrets.cjs");
      const decoded = JSON.parse(vault.decryptString(Buffer.from(data.sealed, "base64")));
      if (decoded.type !== "codexpp.accounts.v1") throw storageError();
      data = decoded.data;
      encrypted = true;
    }
  } catch { throw storageError(); }
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!record(data) || (data.version != null && data.version !== 1) ||
      (data.accounts !== undefined && (!Array.isArray(data.accounts) || !data.accounts.every(record))) ||
      (data.assignments != null && !record(data.assignments)) || (data.native != null && !record(data.native))) {
    throw storageError();
  }
  return {
    ...data, encrypted, version: data.version ?? 1, accounts: data.accounts ?? [], assignments: data.assignments ?? {},
    defaultAccountId: data.defaultAccountId ?? null, activeAccountId: data.activeAccountId ?? null, native: data.native ?? {}
  };
}

function write(data) {
  const { encrypted, ...payload } = data;
  if (!encrypted) return writePrivateJSON(storePath(), payload);
  const vault = require("./provider-secrets.cjs");
  const plain = JSON.stringify({ type: "codexpp.accounts.v1", data: payload });
  const sealed = vault.encryptString(plain);
  // Verify a full round trip before replacing the only copy.
  if (vault.decryptString(sealed) !== plain) throw storageError();
  writePrivateJSON(storePath(), { version: 2, sealed: sealed.toString("base64") });
}

function setProtection(enabled) {
  if (typeof enabled !== "boolean" || process.platform !== "darwin") throw storageError();
  const data = read();
  if (Boolean(data.encrypted) !== enabled) write({ ...data, encrypted: enabled });
  return publicView();
}

function accounts(data = read()) {
  const list = [];
  const base = native.read();
  if (base) {
    // The local "native" slot can change independently of this app. Discard
    // unbound legacy display data rather than show another identity's status.
    const cache = base.accountId && data.native?.displayOwner === base.accountId ? data.native : {};
    list.push({ ...base, ...cache });
  }

  const claimed = new Set(list.map((a) => a.accountId).filter(Boolean));
  for (const account of data.accounts) {
    if (account.accountId && claimed.has(account.accountId)) continue;
    list.push(account);
  }
  return list;
}

function findAccount(id) {
  return accounts().find((a) => a.id === id) ?? null;
}

function activeAccountId(data = read()) {
  const list = accounts(data);
  const active = list.find((a) => a.id === data.activeAccountId);
  if (active) return active.id;
  return list.find(a => a.id === data.defaultAccountId)?.id ??
    list.find((a) => a.id === native.NATIVE_ID)?.id ?? list[0]?.id ?? null;
}

function updateAccount(id, changes, expectedAccountId, baseline) {
  const data = read();

  if (id === native.NATIVE_ID) {
    const current = native.read();
    if (!current?.accountId || (expectedAccountId !== undefined && expectedAccountId !== current.accountId)) return null;
    if (baseline && (current.accessToken !== baseline.accessToken || current.refreshToken !== baseline.refreshToken)) return null;
    const cache = data.native?.displayOwner === current.accountId ? data.native : {};
    data.native = { ...cache, ...changes, displayOwner: current.accountId };
    write(data);
    return findAccount(id);
  }

  const index = data.accounts.findIndex((a) => a.id === id);
  if (index === -1 || (expectedAccountId !== undefined && data.accounts[index].accountId !== expectedAccountId)) return null;
  if (baseline && (data.accounts[index].accessToken !== baseline.accessToken ||
      data.accounts[index].refreshToken !== baseline.refreshToken)) return null;
  data.accounts[index] = { ...data.accounts[index], ...changes };
  write(data);
  return data.accounts[index];
}

function pauseRequests(account, signal) {
  if (!account?.accountId || !signal) return false;
  const current = findAccount(account.id);
  if (!current || current.accountId !== account.accountId) return false;
  const requestPause = guard.next(current, signal);
  if (!requestPause) return false;
  return !!updateAccount(current.id, { requestPause }, current.accountId, account);
}

function upsertAccount(account) {
  const data = read();
  const index = data.accounts.findIndex(
    (a) => a.id === account.id || (account.accountId && a.accountId === account.accountId)
  );
  const slot = index === -1 ? data.accounts.length : index;
  data.accounts[slot] = index === -1 ? account : { ...data.accounts[index], ...account, id: data.accounts[index].id };
  write(data);
  return data.accounts[slot];
}

// Finalize a successful sign-out in one account-store write. The caller has
// already archived native sign-in data, if applicable.
function removeAccount(id, nextId = null) {
  const data = read();
  if (id === native.NATIVE_ID) {
    data.native = {};
  } else {
    const index = data.accounts.findIndex(a => a.id === id);
    if (index === -1) return false;
    data.accounts.splice(index, 1);
  }
  for (const [hostId, assignedId] of Object.entries(data.assignments)) {
    if (assignedId === id) delete data.assignments[hostId];
  }
  if (nextId != null) data.activeAccountId = nextId;
  else if (data.activeAccountId === id) data.activeAccountId = null;
  if (data.defaultAccountId === id || (nextId != null && data.defaultAccountId == null)) {
    data.defaultAccountId = nextId ?? accounts(data)[0]?.id ?? null;
  }
  write(data);
  return true;
}

function setActive(id, preferred = false) {
  const data = read();
  data.activeAccountId = id;
  if (preferred) data.defaultAccountId = id;
  write(data);
}

function setPreferred(id) {
  const data = read();
  data.defaultAccountId = id;
  write(data);
}

function publicView() {
  let data;
  try { data = read(); } catch (error) {
    if (error.code !== "CODEXPP_ACCOUNT_STORE_UNREADABLE") throw error;
    return { activeAccountId: null, defaultAccountId: null, accounts: [], assignments: {}, storageError: error.message };
  }
  return {
    activeAccountId: activeAccountId(data),
    protection: process.platform === "darwin" ? Boolean(data.encrypted) : null,
    defaultAccountId: data.defaultAccountId,
    accounts: accounts(data).map((a) => {
      const usageWindows = usageWindowsForAccount(a);
      const hasStoredWindows = Boolean(a.usageWindows && typeof a.usageWindows === "object");
      const weekly = usageWindows.weekly;
      const fiveHour = usageWindows.fiveHour;
      const fallback = usageWindows.other[0] ?? fiveHour ?? weekly;
      const preferred = weekly ?? fiveHour ?? fallback;
      return {
        id: a.id,
        native: a.native === true,
        label: a.label ?? null,
        email: a.email ?? null,
        planType: a.planType ?? null,
        planWeight: weightFor(a.planType),
        windowMins: preferred?.windowMins ?? (hasStoredWindows ? null : a.windowMins ?? null),
        accountId: a.accountId ?? null,
        avatarUrl: a.avatarUrl ?? null,
        usedPercent: preferred?.usedPercent ?? (hasStoredWindows ? null : a.usedPercent ?? null),
        usageError: a.usageError ?? null,
        sessionUnavailable: a.sessionUnavailable === true,
        pause: guard.active(a),
        usageRestricted: guard.restricted(a),
        resetAt: preferred?.resetAt ?? (hasStoredWindows ? null : a.resetAt ?? null),
        usageWindows
      };
    }),
    assignments: data.assignments
  };
}

module.exports = {
  storePath,
  userDataDir,
  read,
  write,
  accounts,
  findAccount,
  activeAccountId,
  updateAccount,
  pauseRequests,
  upsertAccount,
  removeAccount,
  setActive,
  setProtection,
  setPreferred,
  publicView
};
