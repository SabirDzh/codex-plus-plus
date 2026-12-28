import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildStreams } from '../patch/apply.mjs';
import { nativeAsarPath, portableAsarPath } from '../patch/lib/asar-paths.mjs';
import { windowsOwlProfiles } from '../patch/owl-windows-profiles.mjs';
import { toolbar } from '../patch/owl-renderer.mjs';

const require = createRequire(new URL('../patch/package.json', import.meta.url));
const { createPackageFromStreams, extractFile, listPackage } = require('@electron/asar');

test('Windows Owl profiles keep both legacy builds and exact new archive hashes', () => {
  assert.deepEqual(Object.keys(windowsOwlProfiles).sort(), [
    '26.1215.22330',
    '26.1215.40051',
    '26.1218.51550',
  ]);
  assert.deepEqual(windowsOwlProfiles['26.1215.22330'], {
    headerPicker: false,
    hashes: {
      'app.asar': '636b51878dab139640cfa0ec43fec228f7db9db53ced572a3db8e188374afee0',
      'webview.asar': 'dc3edfb8de9da4f54f991f4b43f0a0fbb8e1b7eae78510e5c68de36f1269d4ce',
    },
  });
  assert.deepEqual(windowsOwlProfiles['26.1215.40051'], {
    headerPicker: false,
    hashes: {
      'app.asar': '51cab95d3b1654037425ff5e08daf706f14d0dfe9504f4f29581020720ae9615',
      'webview.asar': 'e0f9cef95e44df62ee91c41cfe5b78b6fbd17ba1945da8918bcb6ea2b2276db9',
    },
  });
  assert.deepEqual(windowsOwlProfiles['26.1218.51550'], {
    headerPicker: 'shared',
    hashes: {
      'app.asar': '989c8e9108b1cc6c60e794d6ab3269371a77a18e3cd2de274294219b9e2b3475',
      'webview.asar': '8e54adc3b708eadda820e26873107b793e1c56575cd3cf5752722a67459699f0',
    },
  });
  assert.equal(windowsOwlProfiles['unknown'], undefined);
  const hashes = Object.values(windowsOwlProfiles).flatMap((profile) => Object.values(profile.hashes));
  assert.equal(new Set(hashes).size, hashes.length);
  assert(hashes.every((hash) => /^[a-f0-9]{64}$/.test(hash)));
});

test('native ASAR paths read deep entries and portable paths locate renderer bundles', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cxp-asar-paths-'));
  try {
    const source = path.join(root, 'src');
    const entries = {
      '.vite/build/preload.js': 'const preloadFixture = true;\n',
      'webview/assets/async/fixture.js': 'const sharedToolbarFixture = true;\n',
    };
    for (const [entry, data] of Object.entries(entries)) {
      const file = path.join(source, nativeAsarPath(entry));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
    const archive = path.join(root, 'fixture.asar');
    await createPackageFromStreams(archive, buildStreams(source, new Set(), new Set()));
    for (const [entry, data] of Object.entries(entries)) {
      assert.equal(extractFile(archive, nativeAsarPath(entry)).toString(), data);
    }
    const paths = listPackage(archive).map(portableAsarPath);
    assert(paths.includes('/.vite/build/preload.js'));
    assert(paths.includes('/webview/assets/async/fixture.js'));
    assert.equal(paths.filter((entry) => entry.startsWith('/webview/assets/async/') && entry.endsWith('.js')).length, 1);
    // This is the actual Windows regression: the unnormalized deep name fails.
    if (path.sep === '\\') assert.throws(() => extractFile(archive, '.vite/build/preload.js'), /not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared Owl toolbar preserves original actions and conditionally adds one picker', () => {
  const fixture = 'globalThis.toolbar=function({children:a,compact:b,allowShrink:c,secondary:d}){const t="@container/app-shell-header-toolbar",u="ms-auto flex items-center justify-end",v="hidden @2xl/app-shell-header-toolbar:contents";return(0,Q.jsxs)("div",{className:u,children:[a,d]})};';
  const transformed = toolbar(fixture, true);
  const Q = { jsx: (component) => component(), jsxs: (_tag, props) => props.children };
  const ctx = vm.createContext({ Q });
  vm.runInContext(transformed, ctx);
  const props = { children: 'original-primary', compact: false, allowShrink: true, secondary: 'original-secondary' };
  const without = Array.from(ctx.toolbar(props));
  assert.deepEqual(without, [null, 'original-primary', 'original-secondary']);
  ctx.__cxpCurrentAccount = () => 'account-picker';
  assert.deepEqual(Array.from(ctx.toolbar(props)), ['account-picker', 'original-primary', 'original-secondary']);
  assert.throws(() => toolbar(fixture + fixture, true), /Unexpected shared toolbar/);
});

test('a wrong archive at a recognized Windows version does not modify destination', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cxp-owl-source-guard-'));
  try {
    const source = path.join(root, 'source');
    const destination = path.join(root, 'destination');
    const fixture = path.join(root, 'fixture');
    for (const dir of [fixture, path.join(source, 'resources'), path.join(destination, 'resources')]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(fixture, 'package.json'), '{"version":"26.1218.51550"}');
    await createPackageFromStreams(path.join(source, 'resources', 'app.asar'),
      buildStreams(fixture, new Set(), new Set()));
    fs.writeFileSync(path.join(source, 'resources', 'webview.asar'), 'not an official archive');
    const sentinels = {
      'ChatGPT.exe': 'untouched test executable',
      'resources/app.asar': 'untouched app archive',
      'resources/webview.asar': 'untouched webview archive',
    };
    for (const [file, value] of Object.entries(sentinels)) {
      fs.writeFileSync(path.join(destination, nativeAsarPath(file)), value);
    }
    const patcher = fileURLToPath(new URL('../patch/owl.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [patcher, source, destination], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /mismatched app\.asar/);
    for (const [file, value] of Object.entries(sentinels)) {
      assert.equal(fs.readFileSync(path.join(destination, nativeAsarPath(file)), 'utf8'), value);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
