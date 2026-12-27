'use strict';
// macOS Owl. The installation belongs to this Codex++ profile. Only the
// upstream Local Work service can authorize, register or revoke a computer.
const { createHash, randomUUID } = require('node:crypto');
const { realpath, stat } = require('node:fs/promises');
const { join } = require('node:path');
const { execFile } = require('node:child_process');
const { decodeClaims } = require('./claims.cjs');

const registry = 'https://codex-cloud-environments.chatgpt.com/api';
const cliRequirement = 'anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "codex"';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function run(file, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 15000, maxBuffer: 4096 }, (err, stdout) => {
      if (!err) return resolve({ code: 0, stdout });
      if (err.code === 44 || err.code === 45) return resolve({ code: err.code });
      reject(Error('Local Work helper failed'));
    });
    child.stdin.on('error', () => reject(Error('Local Work helper input failed')));
    child.stdin.end(input);
  });
}

async function serviceFor(userDataPath) {
  const dir = await realpath(userDataPath);
  const info = await stat(dir, { bigint: true });
  // A deleted/recreated profile or a clone must register as a fresh device.
  const key = createHash('sha256').update(dir + '\0' + info.birthtimeNs).digest('hex');
  return 'CodexPP Local Work ' + key;
}

async function readOrCreateId(options, invoke) {
  const helper = join(options.resourcesPath, '..', 'MacOS', 'codexpp-work-id');
  const service = await serviceFor(options.userDataPath);
  const call = (op, value) => invoke(helper, [op, '--service', service], value);
  let result = await call('get');
  if (result.code === 44) {
    const added = await call('set', randomUUID());
    if (added.code !== 0 && added.code !== 45) throw Error('Cannot save Local Work installation');
    result = await call('get'); // add-only, including a concurrent first launch
  }
  if (result.code !== 0 || !uuid.test(result.stdout)) throw Error('Invalid Local Work installation');
  return result.stdout;
}

function checkSession(session, principal) {
  const token = session?.token;
  if (!session?.signal || session.signal.aborted || typeof token !== 'string' || /\s/.test(token))
    throw Error('Local Work needs a current ChatGPT session');
  const payload = decodeClaims(token);
  const claims = payload?.['https://api.openai.com/auth'];
  // Same principal mapping as Owl. The CLI and service validate the token.
  if (!principal?.accountId || !principal.userId ||
      (claims?.chatgpt_account_id ?? claims?.account_id) !== principal.accountId ||
      (claims?.user_id ?? claims?.chatgpt_user_id) !== principal.userId ||
      !(payload.exp * 1000 > Date.now()))
    throw Error('Local Work session changed or expired');
}

// The stdio app-server can be signed in to a different subscription than
// CODEX_HOME/auth.json. Use the account that registered this executor. Do not
// copy a login to disk or pass secrets through argv, environment or renderer.
async function prepareExecutor(owner, resourcesPath, invoke) {
  const { browserAccessAuth: registration, authenticatedPrincipal: principal, options } = owner;
  const { signal } = owner.lifetime;
  const bundle = join(resourcesPath, 'codex-cli', 'CodexCLI.app');
  const executable = join(bundle, 'Contents', 'MacOS', 'codex');
  const verified = await invoke('/usr/bin/codesign', ['--verify', '--strict', '-R=' + cliRequirement, bundle]);
  if (verified.code !== 0) throw Error('Unverified Local Work CLI');
  signal.throwIfAborted();
  // Registration can refresh after a 401. Request the resulting session, and
  // keep both cancellation signals valid up to the synchronous spawn.
  const session = await options.appServerClient.getBackendRequestAuth({ refreshToken: false });
  return (spawn, config) => {
    signal.throwIfAborted();
    if (!owner.enabled || owner.disposed || !registration?.signal || registration.signal.aborted ||
        owner.browserAccessAuth !== registration || owner.authenticatedPrincipal !== principal)
      throw Error('Local Work authorization changed');
    checkSession(session, principal);
    const args = config.args.slice(1);
    if (args.at(-7) !== 'exec-server' || args.at(-6) !== '--concurrent-requests' ||
        args.at(-4) !== '--remote' || args.at(-3) !== registry ||
        args.at(-2) !== '--environment-id' || !args.at(-1) || !config.streamStdin ||
        config.env?.CODEX_EXEC_SERVER_EXIT_ON_STDIN_CLOSE !== 'true')
      throw Error('Unexpected Local Work executor configuration');
    args.push('--chatgpt-token-stdin', '--chatgpt-account-id', principal.accountId);
    const child = spawn({ ...config, args: [executable, ...args] });
    // The pipe must remain open. Owl owns the child's lifetime and observes
    // exit/errors via wait(), including when writing the first line fails.
    const input = Buffer.from(session.token + '\n');
    try {
      child.writeStdin(input).catch(() => child.kill()).finally(() => input.fill(0));
    } catch {
      input.fill(0);
      child.kill();
      throw Error('Cannot initialize Local Work executor');
    }
    return child;
  };
}

function createInstallation(options, invoke = run) {
  let current;
  return {
    canRegisterSeparately: false, // no imported or shared legacy identity
    getId() {
      return current ??= readOrCreateId(options, invoke).catch(error => {
        current = null;
        throw error;
      });
    },
    displayName: name => name.slice(0, 90).replace(/[\uD800-\uDBFF]$/u, '') + ' (Codex++)',
    prepareExecutor: owner => prepareExecutor(owner, options.resourcesPath, invoke),
  };
}
module.exports = { createInstallation, serviceFor };
