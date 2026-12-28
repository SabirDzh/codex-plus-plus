const providers = require("./providers.cjs");

// Settings-only discovery remains separate; no conversation relay is started.
function headers(c, session, protocol) {
  const key = providers.secret(c);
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
  if (providers.PRESETS[c.providerId]?.opencode)
    h["x-opencode-session"] = session;
  return h;
}
async function discover(id) {
  // Validate persisted metadata again before decrypting any key or issuing GET.
  // Old or malformed store entries are not trusted merely because an ID matches.
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id))
    throw Error("Invalid connection ID.");
  const matches = providers.read().connections.filter((c) => c?.id === id);
  if (matches.length !== 1) throw Error("Connection not found or ambiguous.");
  const c = matches[0];
  try {
    if (typeof c.endpoint !== "string" ||
        providers.endpoint(c.endpoint) !== c.endpoint ||
        typeof c.providerId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(c.providerId) ||
        (c.secret != null && typeof c.secret !== "string") ||
        !Array.isArray(c.models) ||
        c.models.some((m) => !m || typeof m.id !== "string"))
      throw Error("Invalid persisted connection.");
  } catch {
    throw Error("Invalid persisted connection. Review the saved settings.");
  }
  const expectedSnapshot = JSON.stringify(c);
  const models = [];
  try {
    const r = await fetch(c.endpoint + "/models", {
      headers: headers(
        c,
        "codexpp-model-discovery",
        c.providerId === "anthropic" ? "anthropic" : "responses",
      ),
      signal: AbortSignal.timeout(20000),
      redirect: "error",
    });
    if (!r.ok) throw Error("Model list request failed: HTTP " + r.status);
    const data = await r.json();
    const list = data.data ?? data.models;
    if (!Array.isArray(list) || list.length > 5000)
      throw Error("Invalid model list.");
    const preset = providers.PRESETS[c.providerId] ?? {};
    const curated = preset.models ?? [];
    const old = new Map(c.models.map((m) => [m.id, m]));
    const seen = new Set();
    for (const item of list.slice(0, 500)) {
      const modelId = String(item.id ?? item.name ?? "");
      if (!modelId || modelId.length > 200 || seen.has(modelId)) continue;
      seen.add(modelId);
      const previous = old.get(modelId);
      const known = curated.find((k) => k.id === modelId);
      const definition = {
        id: modelId,
        label: String(item.name ?? modelId).slice(0, 160),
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
      models.push(providers.model(definition));
    }
  } catch {
    // Only the same unchanged connection may receive a failure status.
    // Do not persist remote-provided error text.
    providers.update(id, {
      status: "offline",
      checkedAt: Date.now(),
      lastError: "Connection validation failed.",
    }, expectedSnapshot);
    throw Error(
      "Unable to reach the provider. Check the endpoint and API key.",
    );
  }
  // The check and write are synchronous on the final store read. A response
  // against prior settings cannot overwrite any edited/deleted connection.
  providers.update(id, {
    models,
    status: "ready",
    checkedAt: Date.now(),
    lastError: null,
    cooldownUntil: null,
  }, expectedSnapshot);
  return providers.view();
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
module.exports = { start, prepare, bind, stop, discover, headers };
