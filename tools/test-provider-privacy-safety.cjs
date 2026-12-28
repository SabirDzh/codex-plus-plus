const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..", "hub");
const denied = /External provider conversations are disabled/;

function fixture(allowStorage = true) {
  // All settings here are invented. The mocked fs never reads a user profile.
  const data = {
    version: 1,
    connections: [{
      id: "example-id",
      providerId: "custom",
      label: "Synthetic",
      endpoint: "https://changed.invalid/v1",
      secret: Buffer.from("synthetic-placeholder").toString("base64"),
      enabled: true,
      status: "ready",
      checkedAt: 1,
      models: [{
        id: "example",
        label: "Example",
        protocol: "responses",
        efforts: [],
        defaultEffort: null,
        enabled: true,
        contextWindow: 32768,
        images: false,
        tools: true,
        requestProfile: null,
        supported: true,
      }],
    }],
    preferred: {},
    routes: {
      "legacy-thread": { connectionId: "example-id", modelId: "cxp/custom/example" },
    },
  };
  const original = JSON.stringify(data);
  const io = { reads: 0, writes: 0, sockets: 0, fetches: 0, secrets: 0 };
  const env = {};
  const registry = { read: () => ({ providers: {}, source: null }) };
  const fakeFs = {
    readFileSync() { io.reads++; return original; },
    mkdirSync() { io.writes++; throw Error("fixture writes forbidden"); },
    writeFileSync() { io.writes++; throw Error("fixture writes forbidden"); },
    renameSync() { io.writes++; throw Error("fixture writes forbidden"); },
  };
  const providerMocks = {
    "node:fs": fakeFs,
    "node:path": path,
    "node:crypto": {},
    "./store.cjs": { userDataDir: () => "/synthetic-only" },
    "./provider-registry.cjs": registry,
    "./provider-secrets.cjs": {
      decryptString() { io.secrets++; throw Error("fixture secret reads forbidden"); },
    },
  };
  function load(filename, mocks) {
    const module = { exports: {} };
    const sandbox = {
      module, exports: module.exports,
      require(name) {
        if (!Object.hasOwn(mocks, name)) throw Error("Unexpected module: " + name);
        return mocks[name];
      },
      process: { env },
      URL,
      Buffer,
      fetch() { io.fetches++; throw Error("fixture network forbidden"); },
    };
    // The guard is not exportable or configurable in production. Override
    // only the private lexical function inside this isolated source VM.
    const override = filename === "providers.cjs" && allowStorage ? "\nassertProtectedProviderStorage = () => {};" : "";
    vm.runInNewContext(fs.readFileSync(path.join(root, filename), "utf8") + override, sandbox, { filename });
    return module.exports;
  }
  const providers = load("providers.cjs", providerMocks);
  function gateway() {
    return load("provider-gateway.cjs", {
      "node:http": {
        createServer() { io.sockets++; throw Error("fixture sockets forbidden"); },
      },
      "node:crypto": { randomBytes() { return Buffer.alloc(32); } },
      "./providers.cjs": providers,
      "./provider-wire.cjs": {},
    });
  }
  return { providers, gateway, io, env, data, original };
}

test("external conversational catalog is fail-closed and does not inspect the profile", () => {
  const f = fixture();
  assert.equal(f.providers.catalog().length, 0);
  assert.equal(f.io.reads, 0);
  assert.equal(f.io.writes, 0);
});

test("production provider storage guard denies reads, writes, secret access and discovery before touching any profile", async () => {
  const f = fixture(false);
  for (const operation of [
    () => f.providers.read(), () => f.providers.view(), () => f.providers.encrypt("synthetic"),
    () => f.providers.secret(f.data.connections[0]), () => f.providers.save({ providerId: "custom" }),
    () => f.providers.remove("example-id"), () => f.providers.select("custom", "example-id"),
    () => f.providers.update("example-id", { status: "offline" }),
    () => f.providers.PRESETS.custom, () => Object.keys(f.providers.PRESETS),
  ]) assert.throws(operation, /Provider storage is disabled/);
  await assert.rejects(f.gateway().discover("example-id"), /Provider storage is disabled/);
  assert.deepEqual(f.io, { reads: 0, writes: 0, sockets: 0, fetches: 0, secrets: 0 });
});

test("a legacy pin, unknown thread, and unbound or fork-like request are all denied before reading configuration", () => {
  const f = fixture();
  for (const thread of ["legacy-thread", "unknown-thread", null]) {
    assert.throws(() => f.providers.choose("cxp/custom/example", thread), denied);
  }
  assert.equal(f.io.reads, 0);
  assert.equal(f.io.secrets, 0);
});

test("a previously saved route cannot be silently replaced and existing data is unchanged", () => {
  const f = fixture();
  for (const thread of ["legacy-thread", "unknown-thread"]) {
    assert.throws(() => f.providers.bind(thread, "example-id", "cxp/custom/example"), denied);
  }
  assert.equal(f.io.writes, 0);
  assert.equal(f.io.reads, 0);
  assert.equal(JSON.stringify(f.data), f.original);
});

test("gateway prepare and bind deny all historical and unproven-new conversations before sockets, secrets or fetch", async () => {
  const f = fixture();
  const g = f.gateway();
  for (const thread of ["legacy-thread", "unknown-thread", null]) {
    await assert.rejects(g.prepare("cxp/custom/example", thread), denied);
  }
  assert.throws(() => g.bind("fake-ticket", "unknown-thread"), denied);
  await assert.rejects(g.start(), denied);
  g.stop();
  assert.deepEqual(f.io, { reads: 0, writes: 0, sockets: 0, fetches: 0, secrets: 0 });
  assert.equal(Object.hasOwn(f.env, "CODEXPP_GATEWAY_KEY"), false);
});

test("settings and historical route metadata remain readable without dispatch or deletion", () => {
  const f = fixture();
  const view = f.providers.view();
  assert.equal(view.connections.length, 1);
  assert.equal(view.conversationSending.available, false);
  assert.match(view.conversationSending.reason, denied);
  assert.equal(view.connections[0].hasKey, true);
  assert.equal(Object.hasOwn(view.connections[0], "secret"), false);
  assert.equal(f.providers.read().routes["legacy-thread"].connectionId, "example-id");
  assert.equal(f.io.writes, 0);
  assert.equal(f.io.fetches, 0);
  assert.equal(f.io.secrets, 0);
});

function discoveryFixture(fetcher) {
  const f = fixture();
  const state = JSON.parse(f.original);
  const io = { secretReads: 0, fetches: [], updates: [] };
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const providers = {
    endpoint: f.providers.endpoint,
    model: f.providers.model,
    read: () => clone(state),
    PRESETS: { custom: { protocol: "responses" } },
    discoverySettings(id) {
      // Use the production validator in a second in-memory store snapshot.
      return strictFixture(d => Object.assign(d, clone(state))).providers.discoverySettings(id);
    },
    secret() { io.secretReads++; return "synthetic-key"; },
    update(id, changes, expected) {
      const matches = state.connections.filter((c) => c.id === id);
      if (expected !== undefined &&
          (matches.length !== 1 || JSON.stringify(matches[0]) !== expected))
        throw Error("Connection changed during validation.");
      io.updates.push({ id, changes: clone(changes) });
      Object.assign(matches[0], changes);
      return { ready: true };
    },
    view: () => ({ ready: true }),
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, "provider-gateway.cjs"), "utf8"), {
    module, exports: module.exports,
    require(name) {
      if (name !== "./providers.cjs") throw Error("Unexpected module: " + name);
      return providers;
    },
    AbortSignal,
    fetch(url, options) {
      io.fetches.push({ url, options });
      return fetcher ? fetcher() : Promise.resolve({
        ok: true,
        json: async () => ({ data: [{ id: "example" }] }),
      });
    },
  }, { filename: "provider-gateway.cjs" });
  return { state, io, discover: module.exports.discover };
}

test("settings-only discovery rejects unknown, duplicate and invalid persisted destinations before key access or network", async () => {
  for (const variant of [
    "unknown", "duplicate", "plain-http", "embedded-credentials", "noncanonical",
    "empty-query", "empty-fragment", "invalid-model-list", "invalid-provider-id",
  ]) {
    const f = discoveryFixture();
    if (variant === "duplicate") f.state.connections.push({ ...f.state.connections[0] });
    if (variant === "plain-http") f.state.connections[0].endpoint = "http://example.invalid/v1";
    if (variant === "embedded-credentials") f.state.connections[0].endpoint = "https://user:pass@example.invalid/v1";
    if (variant === "noncanonical") f.state.connections[0].endpoint = "https://example.invalid/v1/";
    if (variant === "empty-query") f.state.connections[0].endpoint = "https://example.invalid/v1?";
    if (variant === "empty-fragment") f.state.connections[0].endpoint = "https://example.invalid/v1#";
    if (variant === "invalid-model-list") f.state.connections[0].models = [null];
    if (variant === "invalid-provider-id") f.state.connections[0].providerId = "bad/provider";
    const before = JSON.stringify(f.state);
    await assert.rejects(f.discover(variant === "unknown" ? "unknown" : "example-id"));
    assert.equal(f.io.secretReads, 0, variant);
    assert.equal(f.io.fetches.length, 0, variant);
    assert.equal(f.io.updates.length, 0, variant);
    assert.equal(JSON.stringify(f.state), before, variant);
  }
});

test("failed delayed settings discovery cannot mark a replaced connection offline", async () => {
  let reject;
  const pending = new Promise((_, fail) => { reject = fail; });
  const f = discoveryFixture(() => pending);
  const request = f.discover("example-id");
  f.state.connections[0].endpoint = "https://replacement.invalid/v1";
  f.state.connections[0].secret = "replacement-placeholder";
  const before = JSON.stringify(f.state);
  reject(Error("network failure"));
  await assert.rejects(request);
  assert.equal(f.io.updates.length, 0);
  assert.equal(JSON.stringify(f.state), before);
});

test("successful delayed settings discovery cannot overwrite new settings on the same endpoint", async () => {
  let resolve;
  const pending = new Promise((finish) => { resolve = finish; });
  const f = discoveryFixture(() => pending);
  const request = f.discover("example-id");
  f.state.connections[0].models[0].enabled = false;
  f.state.connections[0].label = "New settings";
  const before = JSON.stringify(f.state);
  resolve({ ok: true, json: async () => ({ data: [{ id: "example" }] }) });
  await assert.rejects(request);
  assert.equal(f.io.updates.length, 0);
  assert.equal(JSON.stringify(f.state), before);
});

test("conditional provider updates reject a stale settings snapshot before writing", () => {
  const f = fixture();
  assert.throws(() => f.providers.update("example-id", { status: "offline" }, "{}"), /Connection changed during validation/);
  assert.equal(f.io.writes, 0);
});

test("unchanged synthetic discovery only queries models, without conversation data", async () => {
  const f = discoveryFixture();
  const before = JSON.stringify(f.state.routes);
  await f.discover("example-id");
  assert.equal(f.io.secretReads, 1);
  assert.equal(f.io.fetches.length, 1);
  assert.equal(f.io.fetches[0].url, "https://changed.invalid/v1/models");
  assert.equal(f.io.fetches[0].options.method ?? "GET", "GET");
  assert.equal(f.io.fetches[0].options.redirect, "error");
  assert.equal(Object.hasOwn(f.io.fetches[0].options, "body"), false);
  assert.equal(f.io.updates.length, 1);
  assert.equal(f.state.connections[0].status, "ready");
  assert.equal(JSON.stringify(f.state.routes), before);
});

test("even empty query and fragment delimiters are not valid provider endpoints", () => {
  const f = fixture();
  for (const endpoint of ["https://example.invalid/v1?", "https://example.invalid/v1#"])
    assert.throws(() => f.providers.endpoint(endpoint), /query, or a fragment/);
  assert.equal(f.providers.endpoint("https://example.invalid/v1%3F%23"), "https://example.invalid/v1%3F%23");
});

test("a removed connection and its historical route remain untouched after a delayed mock discovery", async () => {
  let resolve;
  const pending = new Promise((finish) => { resolve = finish; });
  const f = discoveryFixture(() => pending);
  const request = f.discover("example-id");
  f.state.connections = [];
  const before = JSON.stringify(f.state);
  resolve({ ok: true, json: async () => ({ data: [{ id: "example" }] }) });
  await assert.rejects(request, /Connection changed during validation/);
  assert.equal(f.io.updates.length, 0);
  assert.equal(JSON.stringify(f.state), before);
});

test("failed mock settings discovery stores only a bounded generic error", async () => {
  for (const failure of [Error("Model synthetic-sensitive-text"), null]) {
    const f = discoveryFixture(() => Promise.reject(failure));
    await assert.rejects(f.discover("example-id"), /Unable to reach the provider/);
    assert.equal(f.io.updates.length, 1);
    assert.equal(f.state.connections[0].lastError, "Connection validation failed.");
    assert.equal(f.state.connections[0].status, "offline");
  }
});

// These fixtures execute both actual modules against an entirely in-memory
// filesystem, cryptography stub, and network stub. No profile is opened.
function strictFixture(transform, reply) {
  const data = JSON.parse(fixture().original);
  data.connections[0].secret = Buffer.from("synthetic-envelope").toString("base64");
  transform?.(data);
  let current = JSON.stringify(data), staged;
  const io = { decrypts: 0, encrypts: 0, fetches: 0, commits: 0, exclusive: 0, tempDirectories: 0 };
  const faults = {};
  const fakeFs = {
    readFileSync() { return current; },
    mkdirSync() {},
    openSync(_, flag) { assert.equal(flag, "wx"); io.exclusive++; if (faults.lock) throw Error("synthetic lock"); return 1; },
    closeSync() {},
    mkdtempSync(prefix) { io.tempDirectories++; return prefix + "synthetic"; },
    writeFileSync(_, value) { staged = value; if (faults.write) throw Error("synthetic write"); },
    renameSync() { if (faults.rename) throw Error("synthetic rename"); current = staged; io.commits++; },
    unlinkSync() {},
    rmdirSync() {},
  };
  const registry = { read: () => ({ providers: {}, source: null, revision: "0".repeat(40) }) };
  const providerMocks = {
    "node:fs": fakeFs, "node:path": path, "node:crypto": { randomUUID: () => "new-synthetic" },
    "./store.cjs": { userDataDir: () => "/synthetic-only" },
    "./provider-registry.cjs": registry,
    "./provider-secrets.cjs": {
      isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "synthetic",
      encryptString() { io.encrypts++; return Buffer.from("synthetic-envelope"); },
      decryptString() { io.decrypts++; return "synthetic-key"; },
    },
  };
  function load(filename, mocks) {
    const module = { exports: {} };
    const override = filename === "providers.cjs" ? "\nassertProtectedProviderStorage = () => {};" : "";
    vm.runInNewContext(fs.readFileSync(path.join(root, filename), "utf8") + override, {
      module, exports: module.exports, URL, Buffer, AbortSignal,
      require(name) { if (!Object.hasOwn(mocks, name)) throw Error("Unexpected module: " + name); return mocks[name]; },
      fetch() { io.fetches++; return Promise.resolve({ ok: true, json: async () => reply ?? { data: [{ id: "example" }] } }); },
    }, { filename });
    return module.exports;
  }
  const providers = load("providers.cjs", providerMocks);
  const gateway = load("provider-gateway.cjs", { "./providers.cjs": providers });
  return { providers, gateway, io, faults, registry, state: () => JSON.parse(current), replace: value => { current = value; } };
}

test("endpoint normalization cannot save an ambiguous repeated trailing slash", () => {
  const { providers } = strictFixture();
  for (const url of ["https://example.invalid/v1//", "https://example.invalid/v1///", "https://example.invalid//"])
    assert.throws(() => providers.endpoint(url));
  for (const url of ["https://example.invalid/v1/", "https://example.invalid/", "https://example.invalid"]) {
    const canonical = providers.endpoint(url);
    assert.equal(providers.endpoint(canonical), canonical);
  }
});

test("invalid or ambiguous persisted settings fail before decryption, fetch or writes", async () => {
  for (const change of [
    d => { d.connections[0].models.push({ ...d.connections[0].models[0] }); },
    d => { d.connections[0].models[0].id = " example "; },
    d => { d.connections[0].models[0].protocol = "unknown"; },
    d => { delete d.connections[0].models[0].protocol; },
    d => { delete d.connections[0].models[0].supported; },
    d => { d.connections[0].models[0].efforts = null; },
    d => { delete d.connections[0].secret; },
    d => { d.connections[0].secret = "!@"; },
    d => { d.connections[0].providerId = "constructor"; },
    d => { d.connections[0].providerId = "__proto__"; },
    d => { d.connections.push({ id: "unrelated", providerId: "missing" }); },
  ]) {
    const f = strictFixture(change), before = JSON.stringify(f.state());
    await assert.rejects(f.gateway.discover("example-id"));
    assert.equal(f.io.decrypts, 0);
    assert.equal(f.io.fetches, 0);
    assert.equal(f.io.commits, 0);
    assert.equal(JSON.stringify(f.state()), before);
  }
});

test("malformed model lists and canonical collisions cannot replace stored models with a ready result", async () => {
  for (const reply of [
    { data: [{ id: "example" }, { id: " example " }] }, { data: [{}] }, { data: [true] },
    { data: [{ id: 1 }] }, { data: [], models: [{ id: "example" }] },
    { data: Array.from({ length: 501 }, (_, i) => ({ id: "example-" + i })) },
  ]) {
    const f = strictFixture(null, reply), before = JSON.stringify(f.state().connections[0].models);
    await assert.rejects(f.gateway.discover("example-id"));
    assert.equal(JSON.stringify(f.state().connections[0].models), before);
    assert.notEqual(f.state().connections[0].status, "ready");
  }
});

test("provider model refresh cannot silently erase disabled saved model settings", async () => {
  const f = strictFixture(d => { d.connections[0].models[0].enabled = false; }, { data: [{ id: "other" }] });
  const before = JSON.stringify(f.state().connections[0].models);
  await assert.rejects(f.gateway.discover("example-id"));
  assert.equal(JSON.stringify(f.state().connections[0].models), before);
  assert.equal(f.state().connections[0].status, "offline");
});

test("failed local mutations cannot commit against malformed or ambiguous settings", () => {
  for (const action of ["remove", "select"]) {
    const f = strictFixture(d => d.connections.push({ id: "unrelated", providerId: "missing" }));
    const before = JSON.stringify(f.state());
    assert.throws(() => action === "remove" ? f.providers.remove("example-id") : f.providers.select("custom", "example-id"));
    assert.equal(f.io.commits, 0);
    assert.equal(JSON.stringify(f.state()), before);
  }
  const f = strictFixture();
  assert.throws(() => f.providers.select("__proto__", null));
  assert.throws(() => f.providers.remove("unknown-id"));
  assert.equal(f.io.commits, 0);
});

test("public view only includes allowlisted connection metadata and redacted diagnostics", () => {
  const f = strictFixture(d => {
    Object.assign(d.connections[0], { apiKey: "synthetic-marker", lastError: "synthetic-marker", usage: { requests: 2, apiKey: "synthetic-marker" }, quota: { status: "available", metrics: [{ label: "synthetic-marker", remainingPercent: 42 }] } });
    d.connections[0].models[0].extra = "synthetic-marker";
  });
  const view = f.providers.view();
  assert.equal(view.connections[0].hasKey, true);
  assert.equal(view.connections[0].usage.requests, 2);
  assert.equal(JSON.stringify(view).includes("synthetic-marker"), false);
  assert.equal(JSON.stringify(view).includes(f.state().connections[0].secret), false);
});

test("store writes use exclusive staging and preserve the original upon failure", () => {
  for (const fault of ["lock", "write", "rename"]) {
    const f = strictFixture(), before = JSON.stringify(f.state());
    f.faults[fault] = true;
    assert.throws(() => f.providers.select("custom", "example-id"));
    assert.equal(f.io.commits, 0);
    assert.equal(JSON.stringify(f.state()), before);
  }
  const f = strictFixture();
  const view = f.providers.select("custom", "example-id");
  assert.equal(f.io.exclusive, 1);
  assert.equal(f.io.tempDirectories, 1);
  assert.equal(f.io.commits, 1);
  assert.equal(view.preferred.custom, "example-id");
});

test("malformed JSON diagnostics are redacted", () => {
  const f = strictFixture();
  f.replace('{"secret":"synthetic-marker",');
  assert.throws(() => f.providers.view(), error => !error.message.includes("synthetic-marker"));
});

test("provider IPC redacts diagnostics and does not report a completed save as failed when a window closes", async () => {
  const handlers = new Map();
  const module = { exports: {} };
  const mocks = {
    electron: {
      app: { on() {} },
      BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send() { throw Error("synthetic-marker"); } } }] },
      ipcMain: { handle(name, fn) { handlers.set(name, fn); } },
    },
    "./providers.cjs": {
      view() { throw Error("synthetic-marker"); },
      save() { return { committed: true }; },
    },
    "./provider-gateway.cjs": {},
    "./store.cjs": {},
    "./trusted-ipc.cjs": { trusted: () => true },
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, "provider-main.cjs"), "utf8"), {
    module, exports: module.exports,
    require(name) { if (!Object.hasOwn(mocks, name)) throw Error("Unexpected module " + name); return mocks[name]; },
  });
  const view = await handlers.get("codexpp:providers:view")({});
  assert.equal(view.ok, false);
  assert.equal(view.error.includes("synthetic-marker"), false);
  const saved = await handlers.get("codexpp:providers:save")({});
  assert.equal(saved.ok, true);
  assert.equal(saved.data.committed, true);
});

test("unreadable native snapshot is not an empty account list or a reason to dispatch usage requests", async () => {
  const handlers = new Map();
  const module = { exports: {} };
  let unexpected = 0;
  const mocks = {
    electron: { app: { on() {} }, BrowserWindow: {}, ipcMain: { handle(name, fn) { handlers.set(name, fn); } } },
    "./providers.cjs": { view: () => ({ connections: [] }) },
    "./provider-gateway.cjs": {},
    "./store.cjs": { publicView: () => ({ accounts: [], storageError: "synthetic-marker" }) },
    "./trusted-ipc.cjs": { trusted: () => true },
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, "provider-main.cjs"), "utf8"), {
    module, exports: module.exports,
    require(name) { if (!Object.hasOwn(mocks, name)) { unexpected++; throw Error("Unexpected module " + name); } return mocks[name]; },
  });
  const result = await handlers.get("codexpp:providers:usage")({});
  assert.equal(unexpected, 0);
  assert.equal(result.ok, true);
  assert.equal(result.data.nativeStatus, "unknown");
  assert.equal(JSON.stringify(result).includes("synthetic-marker"), false);
});

test("production IPC cannot dispatch registry, usage or account selection when provider isolation is unproved", async () => {
  const f = fixture(false), handlers = new Map();
  const module = { exports: {} };
  let unexpected = 0, notifications = 0;
  const mocks = {
    electron: { app: { on() {} }, BrowserWindow: { getAllWindows() { notifications++; throw Error("unexpected notification"); } },
      ipcMain: { handle(name, fn) { handlers.set(name, fn); } } },
    "./providers.cjs": f.providers,
    "./provider-gateway.cjs": f.gateway(),
    "./store.cjs": new Proxy({}, { get() { unexpected++; throw Error("unexpected account access"); } }),
    "./trusted-ipc.cjs": { trusted: () => true },
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, "provider-main.cjs"), "utf8"), {
    module, exports: module.exports,
    require(name) { if (!Object.hasOwn(mocks, name)) { unexpected++; throw Error("Unexpected module " + name); } return mocks[name]; },
  });
  const calls = [
    ["view"], ["save", { providerId: "custom" }], ["remove", "example-id"],
    ["select", "custom", "example-id"], ["discover", "example-id"], ["route", "legacy-thread"],
    ["refresh-registry"], ["usage"], ["native-select", "synthetic-account"], ["native-selected", "synthetic-request", true],
    ["prepare", "cxp/custom/example", "legacy-thread"], ["bind", "synthetic-ticket", "legacy-thread"],
  ];
  for (const [name, ...args] of calls) {
    const result = await handlers.get("codexpp:providers:" + name)({}, ...args);
    assert.equal(result.ok, false, name);
  }
  const catalog = await handlers.get("codexpp:providers:catalog")({});
  assert.equal(catalog.ok, true);
  assert.equal(catalog.data.length, 0);
  assert.equal(unexpected, 0);
  assert.equal(notifications, 0);
  assert.deepEqual(f.io, { reads: 0, writes: 0, sockets: 0, fetches: 0, secrets: 0 });
});

test("historical connection identity changes refuse before encryption without altering any history", () => {
  for (const change of [
    { apiKey: "new-synthetic-key" },
    { endpoint: "https://replacement.invalid/v1", apiKey: "new-synthetic-key" },
    { providerId: "anthropic", endpoint: "https://replacement.invalid/v1", apiKey: "new-synthetic-key" },
  ]) {
    const f = strictFixture(d => {
      d.preferred.custom = "example-id";
      d.connections[0].usage = { requests: 9 };
    });
    const before = JSON.stringify(f.state());
    assert.throws(() => f.providers.save({ id: "example-id", providerId: "custom",
      endpoint: "https://changed.invalid/v1", ...change }), /Historical connection cannot be replaced/);
    assert.equal(JSON.stringify(f.state()), before);
    assert.equal(f.io.encrypts, 0);
    assert.equal(f.io.commits, 0);
  }
  const f = strictFixture(d => { d.routes = { ambiguous: null }; });
  assert.throws(() => f.providers.save({id: "example-id", providerId: "custom",
    endpoint: "https://changed.invalid/v1", apiKey: "new-synthetic-key"}), /Historical connection/);
  assert.equal(f.io.commits, 0);
});

test("unbound connection edits clear stale observations and preference; label edits retain them", () => {
  const priorUsage = { requests: 9, inputTokens: 7, outputTokens: 8, metered: true };
  const make = () => strictFixture(d => {
    d.routes = {};
    d.preferred.custom = "example-id";
    Object.assign(d.connections[0], { usage: priorUsage, quota: { status: "available", updatedAt: 1,
      metrics: [{ label: "Weekly remaining", remainingPercent: 50 }] },
      cooldownUntil: 100, lastError: "local-marker", historicalMarker: "old-identity-only" });
  });
  const retained = make();
  const view = retained.providers.save({ id: "example-id", providerId: "custom",
    endpoint: "https://changed.invalid/v1", label: "New label" });
  assert.equal(view.preferred.custom, "example-id");
  assert.deepEqual(JSON.parse(JSON.stringify(view.connections[0].usage)), priorUsage);
  assert.equal(view.connections[0].status, "ready");

  for (const change of [
    { apiKey: "new-synthetic-key" },
    { endpoint: "https://replacement.invalid/v1", apiKey: "new-synthetic-key" },
    { providerId: "anthropic", endpoint: "https://replacement.invalid/v1", apiKey: "new-synthetic-key" },
  ]) {
    const f = make();
    const view = f.providers.save({ id: "example-id", providerId: "custom",
      endpoint: "https://changed.invalid/v1", ...change });
    const c = view.connections[0];
    assert.equal(c.usage, null);
    assert.equal(c.quota, null);
    assert.equal(c.status, "untested");
    assert.equal(c.checkedAt, null);
    assert.equal(c.cooldownUntil, null);
    assert.equal(c.lastError, null);
    assert.equal(c.models.length, 0);
    assert.equal(Object.hasOwn(view.preferred, "custom"), false);
    assert.equal(Object.hasOwn(f.state().connections[0], "historicalMarker"), false);
  }
  const disabled = make();
  const disabledView = disabled.providers.save({ id: "example-id", providerId: "custom",
    endpoint: "https://changed.invalid/v1", enabled: false });
  assert.equal(Object.hasOwn(disabledView.preferred, "custom"), false);
  assert.equal(disabledView.connections[0].usage.requests, 9);
});

test("public preferences omit references to wrong, missing, or disabled connections without mutating persisted data", () => {
  const f = strictFixture(d => {
    d.connections[0].enabled = false;
    d.preferred = { custom: "example-id", anthropic: "example-id", missing: "missing-id" };
  });
  const before = JSON.stringify(f.state());
  const view = f.providers.view();
  assert.equal(Object.keys(view.preferred).length, 0);
  assert.equal(f.io.commits, 0);
  assert.equal(JSON.stringify(f.state()), before);
});

test("malformed status timestamps cannot produce false confirmed readiness or quota", () => {
  for (const change of [
    c => { delete c.checkedAt; },
    c => { c.checkedAt = -1; },
    c => { c.checkedAt = 0; },
    c => { c.checkedAt = Date.now() + 100000; },
    c => { c.checkedAt = "1"; },
    c => { c.status = "untested"; },
    c => { c.cooldownUntil = "100"; },
  ]) {
    const f = strictFixture(d => change(d.connections[0]));
    assert.throws(() => f.providers.view(), /Provider settings are invalid/);
    assert.equal(f.io.commits, 0);
  }
  for (const updatedAt of [0, Date.now() + 100000]) {
    const f = strictFixture(d => {
      d.connections[0].quota = { status: "available", updatedAt,
        metrics: [{ label: "Weekly remaining", remainingPercent: 50 }] };
    });
    const quota = f.providers.view().connections[0].quota;
    assert.equal(quota.status, "unavailable");
    assert.equal(quota.updatedAt, null);
    assert.equal(quota.metrics.length, 0);
  }
});

test("conditional update rejects a changed catalog before any write", () => {
  const f = strictFixture();
  const snapshot = f.providers.discoverySettings("example-id");
  f.registry.read = () => ({ providers: { custom: {
    name: "Changed synthetic catalog", endpoint: "", protocol: "responses" } }, source: null });
  assert.throws(() => f.providers.update("example-id", { status: "offline", checkedAt: 1 },
    snapshot.expectedSnapshot, snapshot.expectedPreset), /Provider catalog changed/);
  assert.equal(f.io.commits, 0);
});

test("standalone registry runtime operations refuse without filesystem or network access", async () => {
  const module = { exports: {} };
  let touches = 0;
  vm.runInNewContext(fs.readFileSync(path.join(root, "provider-registry.cjs"), "utf8"), {
    module, exports: module.exports,
    require() { touches++; throw Error("Unexpected module access"); },
    fetch() { touches++; throw Error("Unexpected network access"); },
  }, { filename: "provider-registry.cjs" });
  assert.throws(() => module.exports.read(), /catalog storage is disabled/);
  await assert.rejects(module.exports.refresh(), /catalog refresh is disabled/);
  assert.equal(touches, 0);
});

test("explicitly unavailable quota never exposes stale metrics even with a valid timestamp", () => {
  for (const status of ["unavailable", "unknown", null]) {
    const f = strictFixture(d => {
      d.connections[0].quota = { status, updatedAt: 1,
        metrics: [{ label: "Weekly remaining", remainingPercent: 50 }] };
    });
    const quota = f.providers.view().connections[0].quota;
    assert.equal(quota.status, "unavailable");
    assert.equal(quota.updatedAt, 1);
    assert.equal(quota.metrics.length, 0);
    assert.equal(f.io.commits, 0);
  }
  const f = strictFixture(d => {
    d.connections[0].quota = { status: "available", updatedAt: 1,
      metrics: [{ label: "Weekly remaining", remainingPercent: 50 }] };
  });
  const quota = f.providers.view().connections[0].quota;
  assert.equal(quota.status, "available");
  assert.equal(quota.metrics.length, 1);
  assert.equal(quota.metrics[0].remainingPercent, 50);
});
