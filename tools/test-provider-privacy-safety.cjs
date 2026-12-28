const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..", "hub");
const denied = /External provider conversations are disabled/;

function fixture() {
  // All settings here are invented. The mocked fs never reads a user profile.
  const data = {
    version: 1,
    connections: [{
      id: "example-id",
      providerId: "custom",
      label: "Synthetic",
      endpoint: "https://changed.invalid/v1",
      secret: "synthetic-placeholder",
      enabled: true,
      status: "ready",
      models: [{
        id: "example",
        label: "Example",
        protocol: "responses",
        efforts: [],
        enabled: true,
        contextWindow: 32768,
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
      fetch() { io.fetches++; throw Error("fixture network forbidden"); },
    };
    vm.runInNewContext(fs.readFileSync(path.join(root, filename), "utf8"), sandbox, { filename });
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
    secret() { io.secretReads++; return "synthetic-key"; },
    update(id, changes, expected) {
      const matches = state.connections.filter((c) => c.id === id);
      if (expected !== undefined &&
          (matches.length !== 1 || JSON.stringify(matches[0]) !== expected))
        throw Error("Connection changed during validation.");
      io.updates.push({ id, changes: clone(changes) });
      Object.assign(matches[0], changes);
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
