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
