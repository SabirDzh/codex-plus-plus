const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { userDataDir } = require("./store.cjs");

// This source-only revision cannot prove protected ownership of the actual
// provider store or secure storage. Do not read, decrypt, discover, or mutate
// it at runtime on any platform. Synthetic tests replace this private guard
// inside their isolated VM; there is no runtime setting or override.
function assertProtectedProviderStorage() {
  throw Error("Provider storage is disabled in this source-only safety revision.");
}

const FALLBACKS = Object.freeze({
  "opencode-go": {
    name: "OpenCode Go",
    endpoint: "https://opencode.ai/zen/go/v1",
    protocol: "chat",
    opencode: true,
  },
  "opencode-zen": {
    name: "OpenCode Zen",
    endpoint: "https://opencode.ai/zen/v1",
    protocol: "chat",
    opencode: true,
  },
  openrouter: {
    name: "OpenRouter",
    endpoint: "https://openrouter.ai/api/v1",
    protocol: "chat",
  },
  "openai-api": {
    name: "OpenAI API",
    endpoint: "https://api.openai.com/v1",
    protocol: "responses",
  },
  anthropic: {
    name: "Anthropic API",
    endpoint: "https://api.anthropic.com/v1",
    protocol: "anthropic",
  },
  ollama: {
    name: "Ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    protocol: "chat",
    local: true,
  },
  lmstudio: {
    name: "LM Studio",
    endpoint: "http://127.0.0.1:1234/v1",
    protocol: "chat",
    local: true,
  },
  custom: { name: "Custom provider", endpoint: "", protocol: "responses" },
});
function presets(data = read(), registry = require("./provider-registry.cjs").read()) {
  const result = Object.assign(Object.create(null), {
    ...FALLBACKS,
  });
  if (!record(registry?.providers)) throw Error("Provider catalog is invalid.");
  for (const [id, preset] of Object.entries(registry.providers)) {
    if (!validId(id) || !record(preset)) throw Error("Provider catalog is invalid.");
    result[id] = preset;
  }
  for (const c of data.connections) {
    result[c.providerId] ??= {name:c.providerId,endpoint:c.endpoint,protocol:c.models[0]?.protocol??'responses',supported:false,note:'This provider is missing from the current catalog. Your saved connection is preserved.'};
  }
  return result;
}
const PRESETS = new Proxy(
  {},
  {
    get: (_, key) => presets()[key],
    ownKeys: () => Object.keys(presets()),
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
  },
);
const EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];
const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const validId = (value) => typeof value === "string" && ID.test(value) &&
  !Object.hasOwn(Object.prototype, value) && value !== "prototype";
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const stamp = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const observedStamp = (value) => stamp(value) !== null && value > 0 && value <= Date.now() ? value : null;
function validStatusTime(c) {
  return c.status === "untested" ? c.checkedAt == null : observedStamp(c.checkedAt) !== null;
}
const snapshots = new WeakMap();
let encryption;
function cipher() {
  return encryption ?? require("./provider-secrets.cjs");
}
function location() {
  return path.join(userDataDir(), "providers.json");
}
function rawStore() {
  try {
    return fs.readFileSync(location(), "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw Error("Provider settings unavailable.");
  }
}
function validEncrypted(value) {
  if (value == null) return true;
  return typeof value === "string" && value.length > 0 && value.length <= 262144 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) &&
    Buffer.from(value, "base64").toString("base64") === value;
}
function validateStore(data) {
  if (!record(data) || data.version !== 1 || !Array.isArray(data.connections) ||
      (data.preferred != null && !record(data.preferred)) ||
      (data.routes != null && !record(data.routes))) throw Error("Provider settings are invalid.");
  const ids = new Set();
  for (const c of data.connections) {
    if (!record(c) || !validId(c.id) || ids.has(c.id) || !validId(c.providerId) ||
        cleanText(c.label) !== c.label || typeof c.enabled !== "boolean" ||
        !["ready", "offline", "untested"].includes(c.status) ||
        typeof c.endpoint !== "string" || endpoint(c.endpoint) !== c.endpoint ||
        !validEncrypted(c.secret) || (new URL(c.endpoint).protocol === "https:" && !c.secret) ||
        !validStatusTime(c) ||
        (c.cooldownUntil != null && stamp(c.cooldownUntil) === null)) throw Error("Provider settings are invalid.");
    ids.add(c.id);
    const normalized = modelList(c.models);
    if (normalized.some((m, i) => Object.keys(m).some(key =>
      !Object.hasOwn(c.models[i], key) || JSON.stringify(m[key]) !== JSON.stringify(c.models[i][key]))))
      throw Error("Provider settings are invalid.");
  }
  for (const [provider, id] of Object.entries(data.preferred ?? {}))
    if (!validId(provider) || (id !== null && !validId(id))) throw Error("Provider settings are invalid.");
  return data;
}
function read() {
  assertProtectedProviderStorage();
  const raw = rawStore();
  try {
    const data = validateStore(raw === null ? { version: 1, connections: [], routes: {}, preferred: {} } : JSON.parse(raw));
    snapshots.set(data, raw);
    return data;
  } catch {
    // JSON.parse can include snippets of a corrupt file, including credentials.
    throw Error("Provider settings are invalid. Review the saved configuration.");
  }
}
function write(data) {
  assertProtectedProviderStorage();
  validateStore(data);
  if (!snapshots.has(data)) throw Error("Provider settings snapshot is unavailable.");
  const serialized = JSON.stringify(data, null, 2);
  const lock = location() + ".lock";
  let fd, directory, temp;
  try {
    fs.mkdirSync(userDataDir(), { recursive: true });
    // All writers in this module fail closed if another writer holds the lock.
    // Never take over an abandoned lock automatically.
    fd = fs.openSync(lock, "wx", 0o600);
    if (rawStore() !== snapshots.get(data)) throw Error("Provider settings changed.");
    directory = fs.mkdtempSync(path.join(userDataDir(), ".providers-"));
    temp = path.join(directory, "providers.json");
    fs.writeFileSync(temp, serialized, { mode: 0o600, flag: "wx" });
    if (rawStore() !== snapshots.get(data)) throw Error("Provider settings changed.");
    fs.renameSync(temp, location());
  } catch {
    throw Error("Provider settings could not be safely saved.");
  } finally {
    // Unique staging paths only; cleanup cannot turn a committed write into
    // a reported failure. An abandoned lock blocks subsequent writes.
    if (temp) try { fs.unlinkSync(temp); } catch {}
    if (directory) try { fs.rmdirSync(directory); } catch {}
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lock); } catch {}
    }
  }
}
function encrypt(value) {
  assertProtectedProviderStorage();
  const c = cipher();
  if (
    !c.isEncryptionAvailable() ||
    c.getSelectedStorageBackend?.() === "basic_text"
  )
    throw Error(
      "The operating system secure key storage service is unavailable.",
    );
  return c.encryptString(value).toString("base64");
}
function secret(connection) {
  assertProtectedProviderStorage();
  return connection.secret
    ? cipher().decryptString(Buffer.from(connection.secret, "base64"))
    : "";
}
function endpoint(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\x00-\x1f\x7f\\]/.test(value))
    throw Error("Invalid endpoint.");
  const raw = value.trim();
  const authority = raw.match(/^[a-z]+:\/\/([^/?#]*)/i)?.[1];
  if (!authority || /\s/.test(raw) || authority.includes("@")) throw Error("Invalid endpoint.");
  let u;
  try { u = new URL(raw); } catch { throw Error("Invalid endpoint."); }
  if (u.username || u.password || u.href.includes("?") || u.href.includes("#"))
    throw Error("Endpoint must not contain user information, a query, or a fragment.");
  if (
    u.protocol !== "https:" &&
    !(
      u.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
    )
  )
    throw Error("HTTPS veya yerel HTTP endpoint gerekli.");
  // Stripping one slash must never produce another noncanonical saved URL.
  // Multiple trailing slashes may be meaningful to the recipient: reject.
  if (u.pathname.endsWith("//")) throw Error("Ambiguous endpoint path.");
  return u.href.replace(/\/$/, "");
}
function cleanText(v, max = 160) {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v.length > max ||
    /[\x00-\x1f]/.test(v)
  )
    throw Error("Invalid text.");
  return v.trim();
}
function model(v) {
  if (!record(v)) throw Error("Invalid model.");
  const id = cleanText(v.id, 200);
  const protocol = v.protocol ?? "responses";
  if (!["responses", "chat", "anthropic"].includes(protocol))
    throw Error("Invalid model protocol.");
  if (Object.hasOwn(v, "efforts") && !Array.isArray(v.efforts)) throw Error("Invalid effort list.");
  const efforts = [...new Set(v.efforts ?? [])];
  if (efforts.some((e) => !EFFORTS.includes(e))) throw Error("Invalid effort.");
  const defaultEffort = v.defaultEffort ?? efforts[0] ?? null;
  if (defaultEffort !== null && !efforts.includes(defaultEffort))
    throw Error("Default effort is unsupported.");
  const contextWindow = v.contextWindow ?? 32768;
  if (
    !Number.isInteger(contextWindow) ||
    contextWindow < 1024 ||
    contextWindow > 4000000
  )
    throw Error("Invalid context window.");
  for (const key of ["enabled", "images", "tools", "supported"])
    if (Object.hasOwn(v, key) && typeof v[key] !== "boolean") throw Error("Invalid model flag.");
  if (v.requestProfile != null && !validId(v.requestProfile)) throw Error("Invalid model profile.");
  return {
    id,
    label: cleanText(v.label ?? id),
    protocol,
    efforts,
    defaultEffort,
    enabled: v.enabled === true,
    contextWindow,
    images: v.images === true,
    tools: v.tools !== false,
    requestProfile: v.requestProfile ?? null,
    supported: v.supported !== false,
  };
}
function modelList(values) {
  if (!Array.isArray(values) || values.length > 500) throw Error("Invalid model list.");
  const models = values.map(model);
  if (new Set(models.map((m) => m.id)).size !== models.length)
    throw Error("Model list contains duplicate entries.");
  return models;
}
function publicUsage(value) {
  if (!record(value)) return null;
  return { requests: stamp(value.requests), inputTokens: stamp(value.inputTokens),
    outputTokens: stamp(value.outputTokens), metered: value.metered === true };
}
function publicQuota(value) {
  if (!record(value)) return null;
  const labels = new Set(["Rolling remaining", "Weekly remaining", "Monthly remaining"]);
  const metrics = Array.isArray(value.metrics) ? value.metrics.filter((m) =>
    record(m) && labels.has(m.label) && Number.isFinite(m.remainingPercent) && m.remainingPercent >= 0 && m.remainingPercent <= 100
  ).map((m) => ({ label: m.label, remainingPercent: m.remainingPercent })) : [];
  const updatedAt = observedStamp(value.updatedAt);
  const available = value.status === "available" && metrics.length > 0 && updatedAt !== null;
  return { status: available ? "available" : "unavailable",
    updatedAt, metrics: available ? metrics : [] };
}
function publicConnection(c) {
  return { id: c.id, providerId: c.providerId, label: c.label, endpoint: c.endpoint,
    hasKey: Boolean(c.secret), enabled: c.enabled, models: modelList(c.models),
    status: c.status, checkedAt: observedStamp(c.checkedAt),
    lastError: c.lastError ? "Connection validation failed." : null,
    cooldownUntil: stamp(c.cooldownUntil), usage: publicUsage(c.usage), quota: publicQuota(c.quota) };
}
function publicPresets(data, registry) {
  const result = Object.create(null);
  for (const [id, p] of Object.entries(presets(data, registry))) {
    if (!record(p) || !["responses", "chat", "anthropic"].includes(p.protocol) ||
        typeof p.endpoint !== "string" || (p.endpoint ? endpoint(p.endpoint) !== p.endpoint : id !== "custom"))
      throw Error("Provider catalog is invalid.");
    for (const key of ["local", "opencode", "supported"])
      if (Object.hasOwn(p, key) && typeof p[key] !== "boolean") throw Error("Provider catalog is invalid.");
    result[id] = { name: cleanText(p.name), endpoint: p.endpoint, protocol: p.protocol,
      local: p.local === true, opencode: p.opencode === true, supported: p.supported !== false,
      note: typeof p.note === "string" && p.note.length <= 800 && !/[\x00-\x1f]/.test(p.note) ? p.note : "",
      models: modelList(p.models ?? []) };
  }
  return result;
}
function viewOf(d, registry = require("./provider-registry.cjs").read()) {
  validateStore(d);
  return {
    version: 1,
    connections: d.connections.map(publicConnection),
    conversationSending: { available: false, reason: EXTERNAL_CONVERSATIONS_DISABLED },
    preferred: Object.assign(Object.create(null), Object.fromEntries(
      Object.entries(d.preferred ?? {}).filter(([providerId, id]) => id === null ||
        d.connections.some(c => c.id === id && c.providerId === providerId && c.enabled)))),
    presets: publicPresets(d, registry),
    registry: {
      source: registry.source === "duolahypercho/codex-router" ? registry.source : null,
      revision: typeof registry.revision === "string" && /^[0-9a-f]{40}$/i.test(registry.revision) ? registry.revision : "unknown",
      updatedAt: stamp(registry.updatedAt),
    },
    efforts: EFFORTS,
  };
}
function view() { return viewOf(read()); }
function commitView(d, registry) {
  // Everything needed for a successful acknowledgement is validated before
  // the irreversible rename; do not reread an unrelated file after committing.
  const result = viewOf(d, registry);
  write(d);
  return result;
}
function discoverySettings(id) {
  if (!validId(id)) throw Error("Invalid connection ID.");
  const d = read();
  const c = d.connections.find((entry) => entry.id === id);
  if (!c || !c.enabled) throw Error("Connection not found or disabled.");
  const preset = viewOf(d).presets[c.providerId];
  if (!preset || !preset.supported || (!c.secret && !preset.local && c.providerId !== "custom"))
    throw Error("Invalid saved provider settings.");
  return { connection: c, preset, expectedSnapshot: JSON.stringify(c), expectedPreset: JSON.stringify(preset) };
}
function save(input) {
  if (!record(input) || !validId(input.providerId) ||
      (input.id != null && !validId(input.id)) ||
      (input.apiKey != null && typeof input.apiKey !== "string") ||
      (input.endpoint != null && typeof input.endpoint !== "string") ||
      (input.label != null && typeof input.label !== "string") ||
      (input.models != null && !Array.isArray(input.models)) ||
      (input.enabled != null && typeof input.enabled !== "boolean")) throw Error("Invalid connection settings.");
  const d = read();
  const old = input.id ? d.connections.find((c) => c.id === input.id) : null;
  if (input.id && !old) throw Error("Connection not found.");
  const registry = require("./provider-registry.cjs").read();
  const preset = publicPresets(d, registry)[input.providerId];
  if (!preset) throw Error("Unknown provider.");
  if (preset.supported === false)
    throw Error(
      "This provider requires a connection adapter that is not yet supported.",
    );
  const url = endpoint(input.endpoint || preset.endpoint);
  const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (key.length > 8192 || /[\x00-\x1f\x7f]/.test(key))
    throw Error("Invalid API key.");
  if (
    old &&
    (old.endpoint !== url || old.providerId !== input.providerId) &&
    old.secret &&
    !key
  )
    throw Error("Enter the key again when changing the endpoint or provider.");
  if (!key && !old?.secret && !preset.local && input.providerId !== "custom")
    throw Error("An API key is required.");
  if (!key && !old?.secret && new URL(url).protocol !== "http:")
    throw Error("An API key is required for a remote provider.");
  const changed = !old || Boolean(key) || old.endpoint !== url || old.providerId !== input.providerId;
  // A historical route is a reference to the original connection identity.
  // Never repurpose that ID with a new recipient or credential; creating a
  // separate connection preserves both the original settings and history.
  if (old && changed && Object.values(d.routes ?? {}).some(route =>
      !record(route) || !validId(route.connectionId) || route.connectionId === old.id))
    throw Error("Historical connection cannot be replaced. Create a separate connection.");
  const models = modelList(input.models ?? (changed ? [] : old.models));
  const label = cleanText(input.label || preset.name);
  const id = old?.id ?? crypto.randomUUID();
  if (!validId(id) || (!old && d.connections.some(c => c.id === id))) throw Error("Ambiguous connection ID.");
  // No secure storage access until all requested metadata is validated.
  const encrypted = key ? encrypt(key) : (old?.secret ?? null);
  const c = {
    ...(changed ? {} : old),
    id,
    providerId: input.providerId,
    label,
    endpoint: url,
    secret: encrypted,
    enabled: input.enabled !== false,
    models,
    status: changed ? "untested" : old.status,
    checkedAt: changed ? null : old.checkedAt,
    usage: changed ? null : old.usage ?? null,
    lastError: changed ? null : old.lastError,
    cooldownUntil: changed ? null : old.cooldownUntil,
    quota: changed ? null : old.quota,
  };
  d.connections = old
    ? d.connections.map((e) => (e.id === c.id ? c : e))
    : [...d.connections, c];
  if (old && (changed || !c.enabled)) {
    for (const [providerId, id] of Object.entries(d.preferred ?? {}))
      if (id === old.id) delete d.preferred[providerId];
  }
  return commitView(d, registry);
}
function remove(id) {
  const d = read();
  if (!validId(id) || !d.connections.some(c => c.id === id)) throw Error("Connection not found or invalid.");
  d.connections = d.connections.filter((c) => c.id !== id);
  for (const [p, c] of Object.entries(d.preferred ?? {}))
    if (c === id) delete d.preferred[p];
  return commitView(d);
}
function update(id, changes, expectedSnapshot, expectedPreset) {
  if (!validId(id) || !record(changes)) throw Error("Invalid connection update.");
  const d = read();
  const matches = d.connections.filter((c) => c?.id === id);
  if (expectedSnapshot !== undefined &&
      (matches.length !== 1 || JSON.stringify(matches[0]) !== expectedSnapshot))
    throw Error("Connection changed during validation.");
  if (matches.length !== 1) throw Error("Connection not found or ambiguous.");
  const c = matches[0];
  const registry = require("./provider-registry.cjs").read();
  if (expectedPreset !== undefined && JSON.stringify(publicPresets(d, registry)[c.providerId]) !== expectedPreset)
    throw Error("Provider catalog changed during validation.");
  for (const key of Object.keys(changes)) {
    if (!["models", "status", "checkedAt", "lastError", "cooldownUntil", "enabled", "usage", "quota"].includes(key))
      throw Error("Invalid connection update.");
    c[key] = changes[key];
  }
  return commitView(d, registry);
}
function select(providerId, id) {
  if (!validId(providerId) || (id !== null && !validId(id))) throw Error("Invalid selection.");
  const d = read();
  if (!Object.hasOwn(presets(d), providerId)) throw Error("Unknown provider.");
  if (
    id !== null &&
    !d.connections.some(
      (c) => c.id === id && c.providerId === providerId && c.enabled,
    )
  )
    throw Error("No enabled connection found.");
  d.preferred = Object.assign(Object.create(null), d.preferred ?? {}, { [providerId]: id });
  return commitView(d);
}
function slug(c, m) {
  return "cxp/" + c.providerId + "/" + encodeURIComponent(m.id);
}
const EXTERNAL_CONVERSATIONS_DISABLED =
  "External provider conversations are disabled in this safety revision because consent to the current recipient cannot be verified. Existing settings and history are retained.";

// The existing caller contract treats both new chats and forks as unbound
// requests. A persisted route is also insufficient to establish the original
// recipient. Neither is proof of consent to disclose an existing conversation.
// Do not invent a migration, rebind old history, or choose another connection.
function denyExternalConversation() {
  throw Error(EXTERNAL_CONVERSATIONS_DISABLED);
}
function catalog() {
  return [];
}
function choose() {
  denyExternalConversation();
}
function bind() {
  denyExternalConversation();
}
module.exports = {
  model,
  encrypt,
  PRESETS,
  EFFORTS,
  read,
  view,
  save,
  remove,
  select,
  update,
  catalog,
  choose,
  bind,
  denyExternalConversation,
  secret,
  slug,
  endpoint,
  discoverySettings,
  location,
  setEncryptionForTests: (c) => {
    encryption = c;
  },
};
