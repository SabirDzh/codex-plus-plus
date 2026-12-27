// Read-only check for the installed two-archive macOS build.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { extractFile, getRawHeader, listPackage } from '@electron/asar';
import { packageIntegrity } from './owl-integrity.mjs';
import { workMarker } from './owl-local-work.mjs';
import { readIntegrity } from './mac-integrity.mjs';

const src = path.resolve(process.env.SRC_APP || '/Applications/ChatGPT.app', 'Contents');
const dst = path.resolve(process.env.DEST_APP || '/Applications/Codex++.app', 'Contents');
assert.notEqual(fs.realpathSync(src), fs.realpathSync(dst));
let verifyLocalWork = false;
for (const dir of [src, dst]) {
  const plist = path.join(dir, 'Info.plist');
  const field = (name) =>
    execFileSync('plutil', ['-extract', name, 'raw', plist], { encoding: 'utf8' }).trim();
  const version = field('CFBundleShortVersionString');
  const builds = { '26.1209.41427': '40556', '26.1215.40051': '44273', '26.1218.51550': '48034' };
  assert.ok(Object.hasOwn(builds, version), 'unsupported source version: ' + version);
  assert.equal(field('CFBundleVersion'), builds[version]);
  if (dir === dst) {
    verifyLocalWork = ['26.1209.41427', '26.1218.51550'].includes(version);
    assert.equal(field('CFBundleExecutable'), 'Codex++');
    assert.equal(field('LSEnvironment.CODEX_SPARKLE_ENABLED'), 'false');
  }
  execFileSync('codesign', ['--verify', '--deep', '--strict', path.dirname(dir)]);
  const entries = readIntegrity(plist);
  for (const name of ['app.asar', 'webview.asar']) {
    const rel = 'Resources/' + name;
    const file = path.join(dir, rel);
    const digest = createHash('sha256').update(getRawHeader(file).headerString).digest('hex');
    assert.equal(entries[rel].algorithm, 'SHA256');
    assert.equal(entries[rel].hash, digest);
  }
  console.log(path.dirname(dir), 'signature and both ASAR headers OK');
}
packageIntegrity(src, dst, true);
const res = path.join(dst, 'Resources');
for (const name of ['owl.cjs', 'home.cjs', 'login.cjs', 'main.cjs', 'routing.cjs', 'usage.cjs',
  'store.cjs', 'accounts.cjs', 'private-json.cjs', 'native.cjs', 'tokens.cjs', 'trusted-ipc.cjs',
  'profile-menu-submenu.cjs', 'provider-main.cjs', 'provider-secrets.cjs', 'probe.cjs', 'resets.cjs',
  'request-guard.cjs', 'rate-limits.cjs', 'renderer-owl-routing.js', 'renderer-accounts-submenu.js',
  'paused-turns.cjs', 'renderer-paused-turn.js']) {
  assert.ok(
    fs
      .readFileSync(path.join(res, 'hub', name))
      .equals(fs.readFileSync(new URL('../hub/' + name, import.meta.url))),
    name,
  );
}
const app = path.join(res, 'app.asar');
if (verifyLocalWork) {
  assert.ok(fs.readFileSync(path.join(res, 'hub/local-work.cjs')).equals(
    fs.readFileSync(new URL('../hub/local-work.cjs', import.meta.url))));
  execFileSync('codesign', ['--verify', '--strict', path.join(dst, 'MacOS/codexpp-work-id')]);
  const executor = listPackage(app).filter(file => file.startsWith('/.vite/build/') && file.endsWith('.js') &&
    extractFile(app, file.slice(1)).includes(workMarker));
  assert.equal(executor.length, 1, 'Expected one Codex++ Local Work registration adapter');
  console.log('Codex++ Local Work module and Keychain helper OK');
}
assert.ok(extractFile(app, '.vite/build/app-server-host.js').includes('__cxpOwl.connect'));
assert.ok(extractFile(app, '.vite/build/preload.js').includes('codexpp:owl'));
const web = path.join(res, 'webview.asar');
const needed = new Set([
  'data-cxp-pool',
  '_cxpAccountBlock',
  'cxp-provider-settings-entry',
  '__cxpThreadAccountPicker',
  '__cxpCurrentAccount?',
  '__cxpPinThread=',
]);
for (const entry of listPackage(web)) {
  if (!needed.size) break;
  if (!entry.startsWith('/webview/assets/async/') || !entry.endsWith('.js')) continue;
  const js = extractFile(web, entry.slice(1));
  for (const marker of needed) if (js.includes(marker)) needed.delete(marker);
}
assert.deepEqual([...needed], []);
console.log('Codex++ host, preload, profile menu, Providers and thread controls OK');
