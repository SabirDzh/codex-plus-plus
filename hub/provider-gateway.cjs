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
  const c = providers.read().connections.find((c) => c.id === id);
  if (!c) throw Error("Connection not found.");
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
    const models = [];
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
    // A delayed discovery must not overwrite a changed/deleted connection or its key.
    const current = providers.read().connections.find((x) => x.id === id);
    if (
      !current ||
      current.endpoint !== c.endpoint ||
      current.secret !== c.secret
    )
      throw Error("Connection changed during validation.");
    providers.update(id, {
      models,
      status: "ready",
      checkedAt: Date.now(),
      lastError: null,
      cooldownUntil: null,
    });
    return providers.view();
  } catch (e) {
    if (providers.read().connections.some((x) => x.id === id))
      providers.update(id, {
        status: "offline",
        checkedAt: Date.now(),
        lastError: e.message.startsWith("Model")
          ? e.message
          : "Connection validation failed.",
      });
    throw Error(
      "Unable to reach the provider. Check the endpoint and API key.",
    );
  }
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
