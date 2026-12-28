const { app, BrowserWindow, ipcMain } = require("electron");
const providers = require("./providers.cjs");
const gateway = require("./provider-gateway.cjs");
const { trusted } = require("./trusted-ipc.cjs");
function changed() {
  // Notification is best-effort, not the persistence acknowledgement. A window
  // closing after a successful rename must not turn the save into a failure.
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send("codexpp:providers-changed"); } catch {}
    }
  } catch {}
}
function handle(name, fn) {
  ipcMain.handle("codexpp:providers:" + name, async (event, ...args) => {
    let allowed = false;
    try { allowed = trusted(event) === true; } catch {}
    if (!allowed) throw Error("Untrusted provider UI");
    try {
      return { ok: true, data: await fn(event, ...args) };
    } catch {
      // Filesystem / JSON / provider exceptions may contain paths, partial
      // credentials, or untrusted remote content. Never return raw diagnostics.
      return { ok: false, error: name === "prepare" || name === "bind" ?
        "External provider conversations are disabled." : "Provider operation failed. Review local settings." };
    }
  });
}
handle("view", () => providers.view());
handle("catalog", () => providers.catalog());
handle("refresh-registry", () => { throw Error("Provider catalog refresh is disabled."); });
handle("save", (_, input) => {
  const r = providers.save(input);
  changed();
  return r;
});
handle("remove", (_, id) => {
  const r = providers.remove(id);
  changed();
  return r;
});
handle("select", (_, providerId, id) => {
  const r = providers.select(providerId, id);
  changed();
  return r;
});
handle("discover", async (_, id) => {
  const r = await gateway.discover(id);
  changed();
  return r;
});
handle("prepare", (_, modelId, threadId) => gateway.prepare(modelId, threadId));
handle("bind", (_, ticket, threadId) => gateway.bind(ticket, threadId));
handle("route", (_, threadId) => {
  if (typeof threadId !== "string" || !threadId || threadId.length > 512) return null;
  const routes = providers.read().routes ?? {};
  if (!Object.hasOwn(routes, threadId)) return null;
  const route = routes[threadId];
  return typeof route?.connectionId === "string" && route.connectionId.length <= 100 &&
    typeof route.modelId === "string" && route.modelId.length <= 1024 ?
    { connectionId: route.connectionId, modelId: route.modelId } : null;
});
// No account refresh, quota/reset query, or account switching from this
// source-only UI. Unknown is not a measured empty account list.
handle("usage", () => ({ native: [], nativeStatus: "unknown", providers: providers.view() }));
handle("native-select", () => { throw Error("Account selection is disabled."); });
handle("native-selected", () => { throw Error("Account selection is disabled."); });
app.on("before-quit", () => gateway.stop());
