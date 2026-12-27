const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { codexBinary } = require("./login.cjs");
const { fromServer } = require("./rate-limits.cjs");
const guard = require("./request-guard.cjs");

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_PARALLEL_PROBES = 2;
// The probe needs only auth + rate-limit RPCs. Without this minimal config a
// disposable CODEX_HOME initializes plugins and runs `git fetch
// https://github.com/openai/plugins.git` on every quota refresh.
const PROBE_CONFIG = "[features]\nplugins = false\n";

function open({ disablePlugins = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codexpp-probe-"));
  if (disablePlugins) fs.writeFileSync(path.join(home, "config.toml"), PROBE_CONFIG, { mode: 0o600 });
  const child = spawn(codexBinary(), ["app-server"], {
    env: { ...process.env, CODEX_HOME: home, RUST_LOG: "error" },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true
  });

  const pending = new Map();
  let nextId = 1;
  let buffer = "";

  child.stdin.on("error", () => {});
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(Object.assign(new Error("Quota probe failed"), { signal: guard.classify(message.error) }));
        else waiter.resolve(message.result);
      }
    }
  });

  const failPending = (error) => {
    for (const [id, waiter] of pending) {
      pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };
  child.once("error", (error) => failPending(error));
  child.once("exit", (code, signal) => {
    failPending(new Error(`app-server exited (${code ?? signal ?? "unknown"})`));
  });

  const send = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        reject(new Error(`app-server is not running (${method})`));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer, method });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const close = () =>
    new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        try {
          fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // a locked sqlite file must not cost the collected results; the temp dir is cosmetic
        }
        resolve();
      };
      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
      child.once("exit", finish);
      const giveUp = setTimeout(finish, 5000);
      giveUp.unref?.();
      try {
        child.kill();
      } catch {
        finish();
      }
    });

  return { send, close, child };
}

async function readAccount(entry, { disablePlugins = true } = {}) {
  const session = open({ disablePlugins });
  let stage = "start";
  try {
    stage = "initialize";
    await session.send("initialize", {
      clientInfo: { name: "codexpp-hub", version: "1.0.0" },
      capabilities: { experimentalApi: true }
    });
    session.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);

    stage = "login";
    await session.send("account/login/start", {
      type: "chatgptAuthTokens",
      accessToken: entry.accessToken,
      chatgptAccountId: entry.accountId,
      chatgptPlanType: entry.planType ?? null
    });

    stage = "account";
    const account = await session.send("account/read", { refreshToken: false });
    const limits = await session.send("account/rateLimits/read", {});
    if (limits?.accountId != null && limits.accountId !== entry.accountId)
      throw Error("Quota measurement belongs to a different account");
    const snapshot = fromServer(limits);
    if (!snapshot) throw Error("No usable Codex usage measurement");
    return {
      email: account?.account?.email ?? null,
      planType: account?.account?.planType ?? entry.planType ?? null,
      ...snapshot,
      usageAt: Date.now()
    };
  } catch (error) {
    error.probeStage = stage;
    throw error;
  } finally {
    await session.close();
  }
}

async function readOne(entry) {
  try {
    return await readAccount(entry, { disablePlugins: true });
  } catch (firstError) {
    if (firstError?.signal) return { failure: firstError.signal };
    // If a future Codex release rejects/removes the optional `plugins` feature
    // key, the process fails before initialize. Retry once without the override
    // instead of breaking quota refresh. Login/rate-limit errors are not retried.
    if (firstError?.probeStage !== "start" && firstError?.probeStage !== "initialize") {
      console.error("==> codexpp could not read usage");
      return null;
    }
    try {
      return await readAccount(entry, { disablePlugins: false });
    } catch (error) {
      if (error?.signal) return { failure: error.signal };
      console.error("==> codexpp could not read usage");
      return null;
    }
  }
}

async function readUsage(credentials, { shouldProbe, onFailure } = {}) {
  if (credentials.length === 0) return new Map();

  const results = new Map();
  let cursor = 0;
  // One app-server process can only be authenticated to one account at a time,
  // and each rate-limit read is network-bound. Run a bounded small pool so a
  // refresh of several accounts does not serialize several seconds of waiting.
  const workers = Array.from(
    { length: Math.min(MAX_PARALLEL_PROBES, credentials.length) },
    async () => {
      while (cursor < credentials.length) {
        const entry = credentials[cursor++];
        if (shouldProbe && !shouldProbe(entry)) continue;
        const result = await readOne(entry);
        if (result?.failure) onFailure?.(entry, result.failure);
        if (result) results.set(entry.id, result);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

module.exports = { readUsage };
