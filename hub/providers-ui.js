const $ = (id) => document.getElementById(id);
let view = null,
  models = [],
  busy = false,
  dirty = false,
  disposed = false;
// The injection wrapper already declares `dialog`; keep this local name distinct.
const finish = $("finish");
const providerDialogHost = finish?.getRootNode()?.host?.closest("dialog");
const locked = new Map();
const el = (tag, text, className) => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (className) e.className = className;
  return e;
};
function status(text, error = false) {
  $("status").textContent = text;
  $("status").classList.toggle("error", error);
}
async function call(method, ...args) {
  if (isDisposed()) throw Error("Provider settings closed.");
  const r = await window.providers.call(method, ...args);
  if (isDisposed()) throw Error("Provider settings closed.");
  if (r?.ok !== true || !Object.hasOwn(r, "data")) throw Error("Operation failed.");
  return r.data;
}
function lockControls() {
  if (!busy) return;
  for (const control of document.querySelectorAll("button,input,select,textarea")) {
    if (!locked.has(control)) locked.set(control, control.disabled);
    control.disabled = true;
  }
}
function syncAvailability() {
  if (busy) return;
  for (const id of ["add", "refresh-usage", "usage-tab"]) {
    $(id).disabled = !view;
  }
  // The source-only candidate cannot confirm that a stale card still identifies
  // the user-approved destination; never enable catalog or live checks.
  for (const id of ["refresh-registry", "discover"]) $(id).disabled = true;
  $("retry-view").hidden = Boolean(view);
  for (const id of ["connections", "usage", "editor"]) $(id).setAttribute("aria-busy", "false");
}
function discardEditor() {
  $("api-key").value = "";
  $("api-key").placeholder = "";
  $("endpoint").value = "";
  $("label").value = "";
  $("provider").value = "";
  $("provider-note").textContent = "";
  $("enabled").checked = false;
  $("editor").hidden = true;
  $("models").replaceChildren();
  models = [];
  dirty = false;
}
function dispose() {
  if (disposed) return;
  disposed = true;
  view = null;
  discardEditor();
  $("cards").replaceChildren();
  $("usage-cards").replaceChildren();
}
function isDisposed() {
  // close() changes `.open` before its asynchronous close event fires.
  if (providerDialogHost?.open === false) dispose();
  return disposed;
}
function mayDiscard() {
  return $("editor").hidden || (!dirty && !$("api-key").value) ||
    confirm("Discard unsaved provider settings?");
}
function invalidateView() {
  view = null;
  discardEditor();
  $("catalog-info").textContent = "Status unknown";
  $("conversation-status").textContent = "External conversation sending is disabled. Local configuration status is unknown.";
  $("cards").replaceChildren(el("p", "Stored configuration is unavailable or its state is unconfirmed. No provider operations are available until a safe local state is confirmed.", "danger"));
  $("usage-cards").replaceChildren();
}
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = value => typeof value === "string" && Boolean(value.trim());
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value) &&
  !Object.hasOwn(Object.prototype, value) && value !== "prototype";
const textValue = (value, max = 160) => nonempty(value) && value.length <= max && !/[\x00-\x1f]/.test(value);
const protocol = value => ["responses", "chat", "anthropic"].includes(value);
const validEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const validTimestamp = value => value == null || (Number.isSafeInteger(value) && value >= 0);
function validModel(m, publicReadback) {
  return record(m) && textValue(m.id, 200) && textValue(m.label) && protocol(m.protocol) &&
    (!publicReadback || m.id.trim() === m.id && m.label.trim() === m.label) &&
    Array.isArray(m.efforts) && m.efforts.every(e => validEfforts.includes(e)) &&
    (!publicReadback || new Set(m.efforts).size === m.efforts.length) &&
    (m.defaultEffort == null ? (!publicReadback || m.efforts.length === 0) : m.efforts.includes(m.defaultEffort)) &&
    Number.isInteger(m.contextWindow) && m.contextWindow >= 1024 && m.contextWindow <= 4000000 &&
    typeof m.enabled === "boolean" && ["supported", "images", "tools"].every(key =>
      (!publicReadback && m[key] === undefined) || typeof m[key] === "boolean") &&
    (!publicReadback || Object.hasOwn(m, "requestProfile")) && (m.requestProfile == null || identifier(m.requestProfile));
}
function validModels(value, publicReadback = false) {
  return Array.isArray(value) && value.length <= 500 && value.every(m => validModel(m, publicReadback)) &&
    new Set(value.map(m => m.id.trim())).size === value.length;
}
function canonicalEndpoint(value) {
  if (!nonempty(value) || value.length > 2048 || /[\x00-\x1f\x7f\\]/.test(value)) return null;
  const raw = value.trim();
  const authority = raw.match(/^[a-z]+:\/\/([^/?#]*)/i)?.[1];
  if (!authority || /\s/.test(raw) || authority.includes("@")) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password || u.href.includes("?") || u.href.includes("#") || u.pathname.endsWith("//")) return null;
    if (u.protocol !== "https:" && !(u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))) return null;
    return u.href.replace(/\/$/, "");
  } catch { return null; }
}
function validPreset(id, p) {
  return record(p) && textValue(p.name) && p.name.trim() === p.name && typeof p.endpoint === "string" &&
    (p.endpoint ? canonicalEndpoint(p.endpoint) === p.endpoint : id === "custom") && protocol(p.protocol) &&
    ["local", "opencode", "supported"].every(key => typeof p[key] === "boolean") &&
    typeof p.note === "string" && p.note.length <= 800 && !/[\x00-\x1f]/.test(p.note) &&
    validModels(p.models, true);
}
function validConnection(c, presets) {
  return record(c) && identifier(c.id) && identifier(c.providerId) && Object.hasOwn(presets, c.providerId) &&
    textValue(c.label) && c.label.trim() === c.label && typeof c.endpoint === "string" && canonicalEndpoint(c.endpoint) === c.endpoint &&
    typeof c.enabled === "boolean" && typeof c.hasKey === "boolean" &&
    (new URL(c.endpoint).protocol !== "https:" || c.hasKey) && validModels(c.models, true) &&
    ["untested", "ready", "offline"].includes(c.status) && Object.hasOwn(c, "checkedAt") && validTimestamp(c.checkedAt);
}
function acceptView(next) {
  if (!record(next) || next.version !== 1 || !Array.isArray(next.connections) || !record(next.presets) ||
      !record(next.preferred) || !Object.entries(next.preferred).every(([p,id]) => identifier(p) && (id === null || identifier(id))) ||
      typeof next.registry?.revision !== "string" || !/^(?:[0-9a-f]{40}|unknown)$/i.test(next.registry.revision) ||
      !Array.isArray(next.efforts) || next.efforts.length !== validEfforts.length || !next.efforts.every((e,i) => e === validEfforts[i]) ||
      next.conversationSending?.available !== false ||
      !Object.entries(next.presets).every(([id, p]) => identifier(id) && validPreset(id, p)) ||
      !next.connections.every(c => validConnection(c, next.presets)) ||
      new Set(next.connections.map(c => c.id)).size !== next.connections.length)
    throw Error("Invalid local configuration response.");
  view = next;
}
async function run(fn) {
  if (busy || isDisposed()) return false;
  busy = true;
  lockControls();
  for (const id of ["connections", "usage", "editor"]) $(id).setAttribute("aria-busy", "true");
  try {
    await fn();
    return !isDisposed();
  } catch {
    if (isDisposed()) return false;
    // A failed acknowledgement is not proof that a requested change was rolled back.
    invalidateView();
    status("Operation failed or its result is unknown. Unsaved editor fields were cleared; refresh local state before retrying.", true);
    return false;
  } finally {
    for (const [control, disabled] of locked) control.disabled = disabled;
    locked.clear();
    busy = false;
    if (!isDisposed()) syncAvailability();
  }
}
function unavailableButton(label, reason) {
  const b = el("button", label);
  b.type = "button";
  b.disabled = true;
  b.title = reason;
  b.onclick = () => false;
  return b;
}
function savedCheckLabel(c) {
  if (!c.enabled) return "Disabled";
  if (c.status === "untested") return "Not tested";
  if (!Number.isSafeInteger(c.checkedAt) || c.checkedAt <= 0 || c.checkedAt > Date.now()) return "Last check unknown";
  return c.status === "ready" ? "Last check passed" : "Last check failed";
}
async function loadView() {
  acceptView(await call("view"));
  render();
  status("Local configuration loaded. Connection status describes saved checks, not current availability.");
}
function providerName(id) {
  return view.presets[id]?.name ?? id;
}
function render() {
  if (!view) return;
  $("catalog-info").textContent =
    `${Object.keys(view.presets).length} providers · ${view.registry.revision.slice(0, 8)}`;
  $("conversation-status").textContent =
    "External conversation sending is disabled in this safety revision. Only new local settings may be saved. Existing connection edits/deletion, model checks and catalog updates are unavailable because their safety cannot be confirmed.";
  const root = $("cards");
  root.replaceChildren();
  if (!view.connections.length)
    root.append(
      el(
        "div",
        "No providers connected yet. Choose a provider and add your account.",
        "empty",
      ),
    );
  for (const c of view.connections) {
    const card = el("article", undefined, "card");
    const head = el("div", undefined, "card-head");
    const title = el("div");
    title.append(el("h3", c.label), el("p", providerName(c.providerId)));
    head.append(
      title,
      el(
        "span",
        savedCheckLabel(c),
        "badge",
      ),
    );
    card.append(
      head,
      el(
        "p",
        `${c.models.filter((m) => m.enabled).length} models enabled · ${c.hasKey ? "Key saved" : "Local connection"}`,
      ),
    );
    if (c.lastError && c.status !== "ready")
      card.append(el("p", "Last check reported an error.", "danger"));
    const actions = el("div", undefined, "actions");
    actions.append(
      unavailableButton("Edit", "Editing an existing connection is disabled in this source-only revision."),
      unavailableButton("Refresh models", "Live provider verification is disabled."),
      unavailableButton("Delete connection", "Deletion is unavailable without an authoritative connection revision."),
    );
    card.append(actions);
    root.append(card);
  }
  lockControls();
}
function modelRows() {
  const root = $("models");
  root.replaceChildren();
  for (const m of models) {
    const row = el("div", undefined, "model");
    const enabled = el("input");
    enabled.type = "checkbox";
    enabled.checked = m.enabled;
    enabled.disabled = m.supported === false;
    enabled.setAttribute("aria-label", m.label + ": show model");
    enabled.onchange = () => (m.enabled = enabled.checked);
    const title = el("div");
    title.append(
      el("h3", m.label),
      el(
        "small",
        m.id + (m.supported === false ? " · Custom adapter required" : ""),
      ),
    );
    const effort = el("select");
    effort.setAttribute("aria-label", m.label + ": default effort");
    if (!m.efforts.length) {
      effort.append(new Option("No effort options", ""));
      effort.disabled = true;
    } else for (const e of m.efforts) effort.append(new Option(e, e));
    effort.value = m.defaultEffort ?? "";
    effort.onchange = () => (m.defaultEffort = effort.value || null);
    row.append(enabled, title, effort);
    const details = el("details");
    details.append(el("summary", "Model settings"));
    const grid = el("div", undefined, "grid");
    function field(label, value, onchange) {
      const l = el("label", label);
      const i = el("input");
      i.value = value;
      // A submit (including Enter) need not blur the currently edited text field.
      i.addEventListener("input", () => { if (!busy) onchange(i.value); });
      i.onchange = () => { if (!busy) onchange(i.value); };
      l.append(i);
      grid.append(l);
      return i;
    }
    field("Model ID (API)", m.id, (v) => {
      m.id = v;
      title.children[1].textContent = v + (m.supported === false ? " · Custom adapter required" : "");
    });
    field("Display name", m.label, (v) => {
      m.label = v;
      title.children[0].textContent = v;
      enabled.setAttribute("aria-label", v + ": show model");
      effort.setAttribute("aria-label", v + ": default effort");
    });
    const protoLabel = el("label", "API protocol");
    const proto = el("select");
    for (const p of ["responses", "chat", "anthropic"])
      proto.append(new Option(p, p));
    proto.value = m.protocol;
    proto.onchange = () => (m.protocol = proto.value);
    protoLabel.append(proto);
    grid.append(protoLabel);
    field("Supported efforts (comma-separated)", m.efforts.join(","), (v) => {
      m.efforts = v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      m.defaultEffort = m.efforts.includes(m.defaultEffort)
        ? m.defaultEffort
        : (m.efforts[0] ?? null);
      effort.replaceChildren();
      if (!m.efforts.length) effort.append(new Option("No effort options", ""));
      else for (const e of m.efforts) effort.append(new Option(e, e));
      effort.disabled = !m.efforts.length;
      effort.value = m.defaultEffort ?? "";
    });
    field(
      "Context window",
      m.contextWindow,
      (v) => (m.contextWindow = Number(v)),
    );
    details.append(grid);
    row.append(details);
    root.append(row);
  }
  lockControls();
}
function presetChanged() {
  // A draft key must not be carried from one destination to another.
  $("api-key").value = "";
  const p = view?.presets[$("provider").value];
  if (!p || p.supported === false) {
    $("endpoint").value = "";
    $("label").value = "";
    $("provider-note").textContent = "Choose an available provider explicitly.";
    models = [];
    modelRows();
    return;
  }
  $("endpoint").value = p.endpoint;
  $("label").value = p.name;
  $("provider-note").textContent =
    p.note ||
    ($("provider").value === "opencode-go"
      ? "Uses the Go subscription. Connect the paid Zen route separately."
      : "");
  models = structuredClone(p.models ?? []);
  modelRows();
}
function edit() {
  if (isDisposed() || !view || !mayDiscard()) return;
  discardEditor();
  $("editor").hidden = false;
  $("edit-title").textContent = "Add local provider settings";
  $("provider").replaceChildren();
  const placeholder = new Option("Choose a provider", "");
  placeholder.disabled = true;
  $("provider").append(placeholder);
  for (const [id, p] of Object.entries(view.presets).sort((a, b) =>
    a[1].name.localeCompare(b[1].name),
  )) {
    const o = new Option(
      p.name + (p.supported === false ? " · Adapter required" : ""),
      id,
    );
    o.disabled = p.supported === false;
    $("provider").append(o);
  }
  const selected = "opencode-go";
  $("provider").value = view.presets[selected]?.supported !== false && view.presets[selected] ? selected : "";
  presetChanged();
  $("api-key").value = "";
  $("api-key").placeholder = "Key is encrypted on this computer";
  $("enabled").checked = true;
  $("editor").scrollIntoView({ block: "nearest" });
  lockControls();
}
function submitForm() {
  if (busy || isDisposed() || !view || $("editor").hidden) return false;
  // Native validity must be checked before fields are disabled by run().
  if (!$("form").reportValidity()) return false;
  const input = {
    id: null,
    providerId: $("provider").value,
    label: $("label").value,
    endpoint: $("endpoint").value,
    apiKey: $("api-key").value,
    enabled: $("enabled").checked,
    models: structuredClone(models),
  };
  if (!Object.hasOwn(view.presets, input.providerId) || view.presets[input.providerId].supported === false ||
      !nonempty(input.label) || !canonicalEndpoint(input.endpoint) || !validModels(input.models) ||
      new Set(input.models.map(m => m.id.trim())).size !== input.models.length) {
    status("Settings are incomplete or invalid. Review the draft before saving.", true);
    return false;
  }
  return run(() => save(input));
}
async function save(input) {
  if (input.id !== null) throw Error("Existing connection edits are disabled.");
  const previousIds = new Set(view.connections.map(c => c.id));
  const expectedKey = Boolean(input.apiKey.trim());
  let result;
  try {
    result = await call("save", input);
  } finally {
    $("api-key").value = "";
    input.apiKey = "";
  }
  dirty = false;
  try {
    acceptView(result);
  } catch {
    invalidateView();
    status("Save was not confirmed. Local status is unknown; refresh local state before further changes.", true);
    return;
  }
  const matches = view.connections.filter(c => !previousIds.has(c.id));
  // Do not infer ownership of a concurrent new connection from list order.
  const c = matches.length === 1 ? matches[0] : null;
  // Compare only effective local settings, never secret material in a readback.
  const effectiveModels = list => JSON.stringify(list.map(m => ({
    id: m.id.trim(), label: m.label.trim(), protocol: m.protocol,
    efforts: [...new Set(m.efforts)], defaultEffort: m.defaultEffort ?? m.efforts[0] ?? null,
    enabled: m.enabled === true, contextWindow: m.contextWindow,
    images: m.images === true, tools: m.tools !== false, supported: m.supported !== false,
    requestProfile: m.requestProfile ?? null,
  })));
  if (!c || c.providerId !== input.providerId ||
      c.endpoint !== canonicalEndpoint(input.endpoint) ||
      c.label !== input.label.trim() || c.enabled !== input.enabled || c.hasKey !== expectedKey ||
      !validModels(input.models) || effectiveModels(c.models) !== effectiveModels(input.models)) {
    discardEditor();
    render();
    status("Save not confirmed. Could not identify the exact saved settings safely; review local configuration before verifying.", true);
    return;
  }
  discardEditor();
  render();
  status("New local settings saved. Live verification and external conversation sending remain disabled.");
}
function metric(root, label, value) {
  const item = el("div", undefined, "metric");
  if (!/\d/.test(String(value))) item.classList.add("unknown");
  item.append(el("strong", String(value)), el("small", label));
  root.append(item);
}
const finitePercent = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
const finiteCount = value => Number.isSafeInteger(value) && value >= 0;
const remainingPercent = value => finitePercent(value) ? `${100 - value}%` : "Unknown";
async function usage() {
  status("Refreshing usage…");
  const data = await call("usage");
  acceptView(data.providers);
  render();
  const root = $("usage-cards");
  root.replaceChildren();
  const nativeKnown = data.nativeStatus === "known" && Array.isArray(data.native) &&
    data.native.every(a => record(a) && nonempty(a.id)) &&
    new Set(data.native.map(a => a.id)).size === data.native.length;
  if (!nativeKnown) root.append(el("p", "Native account information is unknown. No account state was confirmed.", "danger"));
  for (const a of nativeKnown ? data.native : []) {
    const card = el("article", undefined, "card");
    card.append(
      el(
        "h3",
        `${nonempty(a.label) ? a.label : nonempty(a.email) ? a.email : "ChatGPT account"} · ${nonempty(a.planType) ? a.planType : "ChatGPT"}`,
      ),
    );
    if (a.usageError) card.append(el("p", "Usage check reported an error.", "danger"));
    const metrics = el("div", undefined, "metrics");
    for (const [key, label] of [
      ["fiveHour", "5-hour remaining"],
      ["weekly", "Weekly remaining"],
    ]) {
      const w = a.usageWindows?.[key];
      if (w != null)
        metric(metrics, label, remainingPercent(w.usedPercent));
    }
    if (!metrics.children.length)
      metric(metrics, "Usage remaining", remainingPercent(a.usedPercent));
    metric(metrics, "Reset credits", finiteCount(a.resetCredits) ? a.resetCredits : "Unknown");
    card.append(
      metrics,
      el("p", a.active === true ? "Selected account (read-only)" : "Account information (read-only)"),
    );
    root.append(card);
  }
  for (const c of view.connections) {
    const card = el("article", undefined, "card");
    card.append(el("h3", c.label + " · " + providerName(c.providerId)));
    const metrics = el("div", undefined, "metrics");
    metric(metrics, "Successful requests", finiteCount(c.usage?.requests) ? c.usage.requests : "Not measured yet");
    metric(
      metrics,
      "Input tokens",
      c.usage?.metered === true && finiteCount(c.usage.inputTokens) ? c.usage.inputTokens : "Unknown",
    );
    metric(
      metrics,
      "Output tokens",
      c.usage?.metered === true && finiteCount(c.usage.outputTokens) ? c.usage.outputTokens : "Unknown",
    );
    for (const q of Array.isArray(c.quota?.metrics) ? c.quota.metrics : [])
      if (record(q) && nonempty(q.label)) metric(metrics, q.label, finitePercent(q.remainingPercent) ? q.remainingPercent + "%" : "Unknown");
    card.append(
      metrics,
      el(
        "p",
        c.quota?.status === "available" && Array.isArray(c.quota.metrics) && c.quota.metrics.length &&
          c.quota.metrics.every(q => record(q) && nonempty(q.label) && finitePercent(q.remainingPercent))
          ? "Reported remaining quota comes from the provider API; token counters track usage on this computer."
          : "Unconfirmed metrics are shown as Unknown. The provider's monetary balance is unknown.",
      ),
    );
    root.append(card);
  }
  lockControls();
  status(nativeKnown ? "Usage response read. Unconfirmed metrics are shown as Unknown." : "Native account state is unknown. Provider settings read; unconfirmed metrics are shown as Unknown.", !nativeKnown);
}
$("add").onclick = () => { if (!busy && view) edit(); };
$("cancel").onclick = () => {
  if (!busy && mayDiscard()) discardEditor();
};
$("form").addEventListener("input", () => { if (!busy && !$("editor").hidden) dirty = true; });
$("form").addEventListener("change", () => { if (!busy && !$("editor").hidden) dirty = true; });
$("provider").onchange = () => {
  if (!busy && view) {
    const hadKey = Boolean($("api-key").value);
    presetChanged();
    dirty = true;
    if (hadKey) status("Destination changed. Unsaved key cleared; enter a key for the selected provider.", true);
  }
};
$("endpoint").addEventListener("input", () => {
  if (!busy && $("api-key").value) {
    $("api-key").value = "";
    status("Endpoint changed. Unsaved key cleared; enter a key for this destination.", true);
  }
});
$("form").onsubmit = (e) => {
  e.preventDefault();
  return submitForm();
};
$("discover").disabled = true;
$("discover").title = "Live provider verification is unavailable in this source-only revision.";
$("discover").onclick = () => false;
$("add-model").onclick = () => {
  if (busy || !view || $("editor").hidden || !view.presets[$("provider").value]) return;
  const id = "model-" + (models.length + 1);
  if (models.some(m => m.id === id)) {
    status("The generated model ID conflicts with an existing entry. Review the draft before adding.", true);
    return;
  }
  dirty = true;
  models.push({
    id,
    label: id,
    protocol: view.presets[$("provider").value].protocol,
    efforts: [],
    defaultEffort: null,
    contextWindow: 32768,
    enabled: false,
    images: false,
    tools: true,
    supported: true,
    requestProfile: null,
  });
  modelRows();
};
$("refresh-registry").disabled = true;
$("refresh-registry").title = "Catalog updates are unavailable in this source-only revision.";
$("refresh-registry").onclick = () => false;
$("refresh-usage").onclick = () => !view || busy ? false : run(usage);
const tabs = ["connections-tab", "usage-tab"];
function selectTab(id) {
  for (const tabId of tabs) {
    $(tabId).setAttribute("aria-selected", String(tabId === id));
    $(tabId).tabIndex = tabId === id ? 0 : -1;
  }
}
for (const id of tabs) {
  $(id).addEventListener("keydown", event => {
    if (busy || $("usage-tab").disabled ||
        !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const next = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[1] : tabs.find(x => x !== id);
    event.preventDefault();
    for (const other of tabs) $(other).tabIndex = other === next ? 0 : -1;
    $(next).focus();
  });
}
$("usage-tab").onclick = () => {
  if (busy || !view || !mayDiscard()) return false;
  discardEditor();
  return run(async () => {
    $("connections").hidden = true;
    $("usage").hidden = false;
    selectTab("usage-tab");
    await usage();
  });
};
$("connections-tab").onclick = () => {
  if (busy) return false;
  $("connections").hidden = false;
  $("usage").hidden = true;
  selectTab("connections-tab");
  if (view) render();
};
$("retry-view").onclick = () => {
  if (busy) return false;
  $("connections").hidden = false;
  $("usage").hidden = true;
  selectTab("connections-tab");
  return run(loadView);
};
// In the injected dialog, Escape otherwise closes even when its button is disabled.
if (finish && providerDialogHost) {
  const close = finish.onclick;
  finish.onclick = event => {
    if (busy || !mayDiscard()) {
      event?.preventDefault();
      return;
    }
    discardEditor();
    close?.call(finish, event);
  };
  providerDialogHost.addEventListener("cancel", event => {
    if (busy || !mayDiscard()) event.preventDefault();
    else discardEditor();
  });
  providerDialogHost.addEventListener("close", dispose, { once: true });
}
run(loadView);
