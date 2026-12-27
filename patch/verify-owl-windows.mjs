// Read-only verification for the installed two-archive Windows build.
// Usage: node patch/verify-owl-windows.mjs <source-app-folder> <installed-CodexPP-folder>
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { extractFile, getRawHeader, listPackage } from '@electron/asar';
import { NtExecutable, NtExecutableResource } from 'resedit';
import { windowsOwlProfiles } from './owl-windows-profiles.mjs';
import { nativeAsarPath, portableAsarPath } from './lib/asar-paths.mjs';

const [srcApp, destApp] = process.argv.slice(2).map((p) => path.resolve(p));
if (!srcApp || !destApp) throw Error('Usage: node patch/verify-owl-windows.mjs <source-app-folder> <installed-CodexPP-folder>');
const source = path.join(srcApp, 'resources');
const target = path.join(destApp, 'resources');
assert.notEqual(fs.realpathSync(source), fs.realpathSync(target));
const appVersion = JSON.parse(extractFile(path.join(source, 'app.asar'), 'package.json')).version;
const profile = windowsOwlProfiles[appVersion];
assert.ok(profile, 'unsupported Windows app version ' + appVersion);
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const header = (file) => createHash('sha256').update(getRawHeader(file).headerString).digest('hex');
for (const [name, want] of Object.entries(profile.hashes)) {
  assert.equal(hash(path.join(source, name)), want, 'source hash');
}
assert.ok(fs.existsSync(path.join(destApp, 'ChatGPT.exe')));
const exe = NtExecutable.from(fs.readFileSync(path.join(destApp, 'ChatGPT.exe')), { ignoreCert: true });
const resource = NtExecutableResource.from(exe).entries.find(
  (e) => String(e.type).toUpperCase() === 'INTEGRITY' && String(e.id).toUpperCase() === 'ELECTRONASAR',
);
assert.ok(resource, 'Electron ASAR integrity resource missing');
const records = JSON.parse(Buffer.from(resource.bin).toString('utf8'));
for (const name of ['app.asar', 'webview.asar']) {
  const file = path.join(target, name);
  const record = records.find((r) => r.file.replaceAll('\\', '/') === 'resources/' + name);
  assert.equal(record?.alg, 'SHA256');
  assert.equal(record.value, header(file), name + ' integrity digest');
  console.log(name, 'header digest and executable integrity OK');
}
const app = path.join(target, 'app.asar');
assert.equal(JSON.parse(extractFile(app, 'package.json')).version, appVersion, 'target version');
assert.ok(extractFile(app, nativeAsarPath('.vite/build/app-server-host.js')).includes('__cxpOwl.connect'));
assert.ok(extractFile(app, nativeAsarPath('.vite/build/preload.js')).includes('codexpp:owl'));
for (const name of ['owl.cjs', 'home.cjs', 'login.cjs']) {
  assert.ok(fs.readFileSync(path.join(target, 'hub', name)).equals(
    fs.readFileSync(new URL('../hub/' + name, import.meta.url))), name + ' matches the source');
}
const web = path.join(target, 'webview.asar');
const needed = new Set([
  '_cxpAccountBlock',
  'cxp-provider-settings-entry',
  '__cxpThreadAccountPicker',
  '__cxpPinThread=',
]);
let sharedPickerBundles = 0;
for (const nativeEntry of listPackage(web)) {
  const entry = portableAsarPath(nativeEntry);
  if (!entry.startsWith('/webview/assets/async/') || !entry.endsWith('.js')) continue;
  const js = extractFile(web, nativeAsarPath(entry.slice(1))).toString();
  for (const marker of needed) if (js.includes(marker)) needed.delete(marker);
  if (js.includes('globalThis.__cxpCurrentAccount?')) sharedPickerBundles++;
}
assert.deepEqual([...needed], [], 'missing markers: ' + [...needed].join(', '));
assert.equal(sharedPickerBundles, profile.headerPicker === 'shared' ? 1 : 0, 'shared toolbar picker bundle count');
console.log('Windows ' + appVersion + ' host, profile menu, Providers and thread controls OK');
console.log(profile.headerPicker === 'shared'
  ? 'Shared header account picker verified.'
  : 'Profile-menu switching verified; header picker is not enabled for this build.');
