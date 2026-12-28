const $ = (id) => document.getElementById(id);
let view = null,
  editing = null,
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
  if (!r?.ok) throw Error("Operation failed.");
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
  for (const id of ["add", "refresh-registry", "refresh-usage", "usage-tab"]) {
    $(id).disabled = !view;
  }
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
  editing = null;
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
  $("cards").replaceChildren(el("p", "Stored configuration is unavailable. Refresh local state before making changes.", "danger"));
  $("usage-cards").replaceChildren();
}
function acceptView(next) {
  if (!next || !Array.isArray(next.connections) || !next.presets ||
      !next.preferred || typeof next.registry?.revision !== "string")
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
function button(label, fn) {
  const b = el("button", label);
  b.type = "button";
  b.onclick = () => !view || busy ? false : run(fn);
  return b;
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
    "External conversation sending is disabled in this safety revision. Saving or checking a provider only manages settings; it does not authorize sending conversation history.";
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
        !c.enabled
          ? "Disabled"
          : c.status === "ready"
            ? "Last check passed"
            : c.status === "offline"
              ? "Unavailable"
              : "Not tested",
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
      button("Edit", () => edit(c)),
      button("Refresh models", () => {
        if (!mayDiscard()) return;
        discardEditor();
        return verifyConnection(c.id);
      }),
    );
    actions.append(
      button("Delete connection", async () => {
        if (
          !mayDiscard() || !confirm(
            c.label +
              ": delete this connection? Existing chat history is retained. Sending external conversations remains disabled in this revision.",
          )
        )
          return;
        discardEditor();
        acceptView(await call("remove", c.id));
        render();
        if (view.connections.some(entry => entry.id === c.id))
          status("Deletion not confirmed. Refresh local state before retrying.", true);
        else status("Connection deleted.");
      }),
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
      i.onchange = () => onchange(i.value);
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
function edit(c = null) {
  if (isDisposed() || !view || !mayDiscard()) return;
  discardEditor();
  editing = c?.id ?? null;
  $("editor").hidden = false;
  $("edit-title").textContent = c ? "Edit connection" : "Connect provider";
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
  const selected = c?.providerId ?? "opencode-go";
  $("provider").value = view.presets[selected]?.supported !== false && view.presets[selected] ? selected : "";
  presetChanged();
  if (c) {
    $("label").value = c.label;
    $("endpoint").value = c.endpoint;
    models = structuredClone(c.models);
    modelRows();
  }
  $("api-key").value = "";
  $("api-key").placeholder = c?.hasKey
    ? "Leave blank to keep the saved key"
    : "Key is encrypted on this computer";
  $("enabled").checked = c?.enabled ?? true;
  $("editor").scrollIntoView({ block: "nearest" });
  lockControls();
}
function applyStoredConnection(c) {
  if (!c || !view?.presets[c.providerId]) {
    discardEditor();
    return false;
  }
  editing = c.id;
  $("provider").value = c.providerId;
  $("label").value = c.label;
  $("endpoint").value = c.endpoint;
  $("enabled").checked = c.enabled;
  $("api-key").value = "";
  $("api-key").placeholder = c.hasKey ? "Leave blank to keep the saved key" : "Key is encrypted on this computer";
  models = structuredClone(c.models);
  dirty = false;
  modelRows();
  return true;
}
async function verifyConnection(id, saved = false) {
  try {
    acceptView(await call("discover", id));
    const c = view.connections.find(entry => entry.id === id);
    if (editing === id && !$("editor").hidden) applyStoredConnection(c);
    render();
    if (c?.enabled && c.status === "ready")
      status(saved ? "Saved. Last verification passed; future availability is not guaranteed." :
        "Last verification passed; future availability is not guaranteed.");
    else status((saved ? "Saved. " : "") + "Verification did not confirm a ready connection.", true);
  } catch {
    if (isDisposed()) return;
    // Discovery can change stored status before returning an error. Re-read only
    // local state; do not repeat the remote verification or claim save failed.
    try {
      acceptView(await call("view"));
      const c = view.connections.find(entry => entry.id === id);
      if (editing === id && !$("editor").hidden) applyStoredConnection(c);
      render();
      status((saved ? "Saved. " : "") + "Verification failed. Local configuration reread; current availability is unconfirmed.", true);
    } catch {
      if (isDisposed()) return;
      invalidateView();
      status((saved ? "Saved. " : "") + "Verification failed and local status is unknown. Refresh local state.", true);
    }
  }
}
function submitForm(discover = false) {
  if (busy || isDisposed() || !view || $("editor").hidden) return false;
  // Native validity must be checked before fields are disabled by run().
  if (!$("form").reportValidity()) return false;
  const input = {
    id: editing,
    providerId: $("provider").value,
    label: $("label").value,
    endpoint: $("endpoint").value,
    apiKey: $("api-key").value,
    enabled: $("enabled").checked,
    models: structuredClone(models),
  };
  return run(() => save(input, discover));
}
async function save(input, discover) {
  const previousIds = new Set(view.connections.map(c => c.id));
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
    status("Saved. Local status is unknown; refresh local state before further changes.", true);
    return;
  }
  const matches = input.id
    ? view.connections.filter(c => c.id === input.id)
    : view.connections.filter(c => !previousIds.has(c.id));
  // Do not infer ownership of a concurrent new connection from list order.
  const c = matches.length === 1 ? matches[0] : null;
  if (!c || c.providerId !== input.providerId ||
      c.endpoint !== input.endpoint.trim().replace(/\/$/, "") ||
      c.label !== input.label.trim() || !applyStoredConnection(c)) {
    discardEditor();
    render();
    status("Saved. Could not identify the exact connection safely; review local configuration before verifying.", true);
    return;
  }
  render();
  status("Settings saved. External conversation sending remains disabled.");
  if (discover) await verifyConnection(c.id, true);
}
function metric(root, label, value) {
  const item = el("div", undefined, "metric");
  if (!/\d/.test(String(value))) item.classList.add("unknown");
  item.append(el("strong", String(value)), el("small", label));
  root.append(item);
}
async function usage() {
  status("Refreshing usage…");
  const data = await call("usage");
  acceptView(data.providers);
  render();
  const root = $("usage-cards");
  root.replaceChildren();
  for (const a of data.native) {
    const card = el("article", undefined, "card");
    card.append(
      el(
        "h3",
        `${a.label ?? a.email ?? "ChatGPT account"} · ${a.planType ?? "ChatGPT"}`,
      ),
    );
    if (a.usageError) card.append(el("p", "Usage check reported an error.", "danger"));
    const metrics = el("div", undefined, "metrics");
    for (const [key, label] of [
      ["fiveHour", "5-hour remaining"],
      ["weekly", "Weekly remaining"],
    ]) {
      const w = a.usageWindows?.[key];
      if (w?.usedPercent != null)
        metric(metrics, label, `${100 - w.usedPercent}%`);
    }
    if (!metrics.children.length && Number.isFinite(a.usedPercent))
      metric(metrics, "Usage remaining", `${100-a.usedPercent}%`);
    metric(metrics, "Reset credits", a.resetCredits ?? "Unknown");
    card.append(
      metrics,
      button(a.active ? "Selected account ✓" : "Use this account", async () => {
        await call("native-select", a.id);
        await usage();
      }),
    );
    root.append(card);
  }
  for (const c of view.connections) {
    const card = el("article", undefined, "card");
    card.append(el("h3", c.label + " · " + providerName(c.providerId)));
    const metrics = el("div", undefined, "metrics");
    metric(metrics, "Successful requests", c.usage?.requests ?? "Not measured yet");
    metric(
      metrics,
      "Input tokens",
      c.usage?.metered ? c.usage.inputTokens : "Unknown",
    );
    metric(
      metrics,
      "Output tokens",
      c.usage?.metered ? c.usage.outputTokens : "Unknown",
    );
    for (const q of c.quota?.metrics ?? [])
      metric(metrics, q.label, q.remainingPercent + "%");
    card.append(
      metrics,
      el(
        "p",
        c.quota?.status === "available"
          ? "Remaining quota comes from the provider API; token counters track usage on this computer."
          : "Token counters track usage on this computer. The provider's remaining quota and monetary balance are unknown.",
      ),
    );
    root.append(card);
  }
  lockControls();
  status("Usage refreshed.");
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
$("discover").onclick = () => submitForm(true);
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
  });
  modelRows();
};
$("refresh-registry").onclick = () => {
  if (busy || !view || !mayDiscard()) return false;
  discardEditor();
  return run(async () => {
    status("Downloading the provider and model catalog…");
    acceptView(await call("refresh-registry"));
    render();
    status("Catalog refreshed. Review any changes before sending data to a provider.");
  });
};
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
