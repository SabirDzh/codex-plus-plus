const providers = require("./providers.cjs");

// Settings-only discovery remains separate; no conversation relay is started.
function headers(c, preset, session, protocol) {
  const key = providers.secret(c);
  if (typeof key !== "string" || key.length > 8192 || /[\x00-\x1f\x7f]/.test(key) || (c.secret && !key))
    throw Error("Invalid saved key.");
  const h = {
    "Content-Type": "application/json",
    "User-Agent": "CodexPlusPlus/1.0",
    Accept: "application/json",
  };
  if (key) {
    if (protocol === "anthropic") h["x-api-key"] = key;
    else h.Authorization = "Bearer " + key;
  }
  if (protocol === "anthropic") h["anthropic-version"] = "2023-06-01";
  if (preset.opencode)
    h["x-opencode-session"] = session;
  return h;
}
async function discover(id) {
  // Validate persisted metadata again before decrypting any key or issuing GET.
  // Old or malformed store entries are not trusted merely because an ID matches.
  const { connection: c, preset, expectedSnapshot, expectedPreset } = providers.discoverySettings(id);
  const models = [];
  try {
    const r = await fetch(c.endpoint + "/models", {
      headers: headers(
        c,
        preset,
        "codexpp-model-discovery",
        c.providerId === "anthropic" ? "anthropic" : "responses",
      ),
      signal: AbortSignal.timeout(20000),
      redirect: "error",
    });
    if (r?.ok !== true) throw Error("Model list request failed.");
    const data = await r.json();
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Number(Object.hasOwn(data, "data")) + Number(Object.hasOwn(data, "models")) !== 1)
      throw Error("Invalid model list.");
    const list = data.data ?? data.models;
    if (!Array.isArray(list) || !list.length || list.length > 500)
      throw Error("Invalid model list.");
    const curated = preset.models ?? [];
    const old = new Map(c.models.map((m) => [m.id, providers.model(m)]));
    const seen = new Set();
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw Error("Invalid model entry.");
      const modelId = Object.hasOwn(item, "id") ? item.id : item.name;
      if (typeof modelId !== "string" || modelId.trim() !== modelId ||
          !modelId || modelId.length > 200 || /[\x00-\x1f\x7f]/.test(modelId) || seen.has(modelId) ||
          (item.name != null && (typeof item.name !== "string" || !item.name.trim() || item.name.length > 160 || /[\x00-\x1f\x7f]/.test(item.name))) ||
          (item.context_length != null && (!Number.isInteger(item.context_length) || item.context_length < 1024 || item.context_length > 4000000)))
        throw Error("Invalid or ambiguous model entry.");
      const previous = old.get(modelId);
      const known = curated.find((k) => k.id === modelId);
      const definition = {
        id: modelId,
        label: (item.name ?? modelId).slice(0, 160),
        protocol: preset.protocol ?? "responses",
        efforts: [],
        defaultEffort: null,
        contextWindow: item.context_length ?? 32768,
        images: false,
        tools: true,
        ...previous,
        ...known,
        enabled: previous?.enabled === true,
      };
      if (
        previous?.defaultEffort &&
        definition.efforts.includes(previous.defaultEffort)
      )
        definition.defaultEffort = previous.defaultEffort;
      const normalized = providers.model(definition);
      if (normalized.id !== modelId || seen.has(normalized.id)) throw Error("Ambiguous model list.");
      seen.add(normalized.id);
      models.push(normalized);
    }
    if (c.models.some(m => !seen.has(m.id))) throw Error("Existing models were omitted.");
  } catch {
    // Only the same unchanged connection may receive a failure status.
    // Do not persist remote-provided error text.
    providers.update(id, {
      status: "offline",
      checkedAt: Date.now(),
      lastError: "Connection validation failed.",
    }, expectedSnapshot, expectedPreset);
    throw Error(
      "Unable to reach the provider. Check the endpoint and API key.",
    );
  }
  // The check and write are synchronous on the final store read. A response
  // against prior settings cannot overwrite any edited/deleted connection.
  return providers.update(id, {
    models,
    status: "ready",
    checkedAt: Date.now(),
    lastError: null,
    cooldownUntil: null,
  }, expectedSnapshot, expectedPreset);
}
// No caller-provided thread ID or unbound ticket establishes trusted consent
// for the full conversation. Disable dispatch at every public entry point,
// retaining existing settings and route metadata for inspection only.
async function start() {
  providers.denyExternalConversation();
}
async function prepare() {
  providers.denyExternalConversation();
}
function bind() {
  providers.denyExternalConversation();
}
function stop() {
  // The conversation server is intentionally never created.
}
module.exports = { start, prepare, bind, stop, discover };
