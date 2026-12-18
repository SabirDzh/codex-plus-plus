// Read-only verification for the installed two-archive Windows 26.1215 build.
// Usage: node patch/verify-owl-windows.mjs <source-app-folder> <installed-CodexPP-folder>
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { extractFile, getRawHeader, listPackage } from '@electron/asar';
import { NtExecutable, NtExecutableResource } from 'resedit';

const [srcApp, destApp] = process.argv.slice(2).map((p) => path.resolve(p));
if (!srcApp || !destApp) throw Error('Usage: node patch/verify-owl-windows.mjs <source-app-folder> <installed-CodexPP-folder>');
const source = path.join(srcApp, 'resources');
const target = path.join(destApp, 'resources');
assert.notEqual(fs.realpathSync(source), fs.realpathSync(target));
const versions = {
  '26.1215.22330': {
    app: '636b51878dab139640cfa0ec43fec228f7db9db53ced572a3db8e188374afee0',
    webview: 'dc3edfb8de9da4f54f991f4b43f0a0fbb8e1b7eae78510e5c68de36f1269d4ce',
  },
  '26.1215.40051': {
    app: '51cab95d3b1654037425ff5e08daf706f14d0dfe9504f4f29581020720ae9615',
    webview: 'e0f9cef95e44df62ee91c41cfe5b78b6fbd17ba1945da8918bcb6ea2b2276db9',
  },
};
const appVersion = JSON.parse(extractFile(path.join(source, 'app.asar'), 'package.json')).version;
const expected = versions[appVersion];
assert.ok(expected, 'unsupported Windows app version ' + appVersion);
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const header = (file) => createHash('sha256').update(getRawHeader(file).headerString).digest('hex');
for (const [name, want] of Object.entries(expected)) {
  assert.equal(hash(path.join(source, name + '.asar')), want, 'source hash');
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
assert.ok(extractFile(app, '.vite/build/app-server-host.js').includes('__cxpOwl.connect'));
assert.ok(extractFile(app, '.vite/build/preload.js').includes('codexpp:owl'));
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
for (const entry of listPackage(web)) {
  if (!needed.size) break;
  if (!entry.startsWith('/webview/assets/async/') || !entry.endsWith('.js')) continue;
  const js = extractFile(web, entry.slice(1)).toString();
  for (const marker of needed) if (js.includes(marker)) needed.delete(marker);
}
assert.deepEqual([...needed], [], 'missing markers: ' + [...needed].join(', '));
console.log('Windows ' + appVersion + ' host, profile menu, Providers and thread controls OK');
console.log('Note: the 26.1215 Windows build ships profile-menu switching; the old header picker is not present in its slot-based toolbar.');
