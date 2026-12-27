// Installer for the two-archive Owl desktop build. Refuse mixed or unknown releases.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parse } from 'acorn';
import { extractAll, extractFile, getRawHeader, createPackageFromStreams } from '@electron/asar';
import { buildStreams, collectSourceUnpackedSets } from './apply.mjs';
import { readIntegrity } from './mac-integrity.mjs';
import patches from './patches/index.mjs';
import { hosted } from './owl-host.mjs';
import { executorSelector, patchLocalWork } from './owl-local-work.mjs';
import { renderer } from './owl-renderer.mjs';
import { updateWindowsIntegrityArchives } from './windows-integrity.mjs';
const [srcApp, destApp] = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const windowsLayout =
  fs.existsSync(path.join(srcApp, 'resources', 'app.asar')) &&
  !fs.existsSync(path.join(srcApp, 'Contents', 'Resources', 'app.asar'));
const resourceDir = (app) => windowsLayout ? path.join(app, 'resources') : path.join(app, 'Contents', 'Resources');
const source = fs.realpathSync(resourceDir(srcApp));
const dest = fs.realpathSync(resourceDir(destApp));
const plist = windowsLayout ? null : path.join(dest, '..', 'Info.plist');
if (source === dest || (windowsLayout
  ? !fs.existsSync(path.join(destApp, 'ChatGPT.exe'))
  : !fs.existsSync(path.join(dest, '..', 'MacOS', 'Codex++-bin'))))
  throw Error('A separate Codex++ application is required');
const hash = (data) => createHash('sha256').update(data).digest('hex');
const digest = (file) => hash(getRawHeader(file).headerString);
const metadata = windowsLayout ? null : readIntegrity(path.join(source, '..', 'Info.plist'));
const packageVersion = JSON.parse(extractFile(path.join(source, 'app.asar'), 'package.json')).version;
const profiles = windowsLayout ? {
  '26.1215.22330': {
    headerPicker: false,
    hashes: {
      'app.asar': '636b51878dab139640cfa0ec43fec228f7db9db53ced572a3db8e188374afee0',
      'webview.asar': 'dc3edfb8de9da4f54f991f4b43f0a0fbb8e1b7eae78510e5c68de36f1269d4ce',
    },
  },
  '26.1215.40051': {
    headerPicker: false,
    hashes: {
      'app.asar': '51cab95d3b1654037425ff5e08daf706f14d0dfe9504f4f29581020720ae9615',
      'webview.asar': 'e0f9cef95e44df62ee91c41cfe5b78b6fbd17ba1945da8918bcb6ea2b2276db9',
    },
  },
} : {
  '26.1218.51550': {
    headerPicker: 'shared',
    localWork: true,
    hashes: {
      'app.asar': '1239f6424b6b10fccfea89d68932b626e4f9b8039e7bdb0f8f111d3e13a83c30',
      'webview.asar': 'a41488522e51d771d7a0352c05ffe0d45a593b0532eb2ae06e48bc573faa2edd',
    },
  },
  '26.1209.41427': {
    headerPicker: true,
    localWork: true,
    hashes: {
      'app.asar': '5263f5ab0f2f08a8648e47b3b80adeada62d7718b75d894d4cca9b9044e5e86e',
      'webview.asar': 'a2f3c118a012a47870f97351c6d2375cdceff0c477a45e439a3bca4814cb11e1',
    },
  },
  '26.1215.40051': {
    headerPicker: false,
    hashes: {
      'app.asar': '0a3404124bb6202728d1d508b2042aea05cb0a9d7eca6c60627b1526ff243ced',
      'webview.asar': '80c043c21c74dd954442a23e6904cdfd12b011bf4b3fa2e8641100b63fb097d2',
    },
  },
};
const profile = profiles[packageVersion];
if (!profile) throw Error('Unexpected app version: ' + packageVersion);
const hashes = profile.hashes;
for (const [file, expected] of Object.entries(hashes)) {
  const src = path.join(source, file),
    entry = metadata?.['Resources/' + file];
  if (hash(fs.readFileSync(src)) !== expected ||
      (!windowsLayout && (entry.algorithm !== 'SHA256' || digest(src) !== entry.hash)))
    throw Error('Expected official ChatGPT ' + packageVersion + ', mismatched ' + file);
}
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codexpp-owl-'));
try {
  for (const file of Object.keys(hashes)) {
    const src = path.join(source, file),
      dst = path.join(dest, file);
    const root = path.join(temp, file.replace('.asar', ''));
    extractAll(src, root);
    const changed = new Map();
    function patch(rel, operation) {
      const f = path.join(root, rel),
        s = fs.readFileSync(f, 'utf8');
      const code = operation(s);
      if (!code || code === s) throw Error('Unchanged: ' + rel);
      parse(code, { ecmaVersion: 'latest', sourceType: file === 'app.asar' ? 'script' : 'module' });
      changed.set(rel, hash(code));
      fs.writeFileSync(f, code);
      // A precompiled cache is specific to the exact input script.
      fs.rmSync(f + '.owl-cjs-cache', { force: true });
      console.log('  syntax ok', rel);
    }
    function find(folder, term) {
      const found = fs
        .readdirSync(path.join(root, folder))
        .filter((f) => f.endsWith('.js') && fs.readFileSync(path.join(root, folder, f)).includes(term));
      if (found.length !== 1) throw Error(term + ': expected a single bundle, found ' + found.length);
      return folder + '/' + found[0];
    }
    function apply(id, code) {
      const p = patches.find((p) => p.id.startsWith(id + '-'));
      const result = p.apply(code);
      if (!result.includes(p.marker)) throw Error('Patch marker missing: ' + p.id);
      return result;
    }
    if (file === 'app.asar') {
      const build = '.vite/build/';
      patch(
        build + 'early-bootstrap.js',
        (s) =>
          apply('020', s) +
          '\n;require(require("node:path").join(process.resourcesPath,"hub","owl.cjs")).register();',
      );
      hosted({ patch, find });
      if (profile.localWork) patch(find('.vite/build', executorSelector), patchLocalWork);
      patch(
        build + 'preload.js',
        (s) =>
          s +
          '\n;if (location.protocol==="app:" && location.hostname==="-" && window.top===window) {\n' +
          ['030', '100', '110', '120-provider']
            .reduce((code, id) => apply(id, code), s)
            .slice(s.length)
            .replace(
              'authRefresh: (hostId, params) => ipcRenderer.invoke("codexpp:auth-refresh", hostId, params),',
              'owl:(op,id)=>ipcRenderer.invoke("codexpp:owl",op,id),',
            )
            .replace(/^ +(?:activate|logoutPlan|logoutCommit):.*$/gm, '') +
          '\n}\n',
      );
      patch(find('.vite/build', '.app.setPath("userData"'), (s) => {
        const patterns = [
          /(\w+\.app\.setPath\("userData",\(0,\w+\.\w+\)\(\{appDataPath:\w+\.app\.getPath\("appData"\),buildFlavor:\w+,env:process\.env\}\)\))/g,
          /(\w+\.app\.setPath\("userData",\w+\.\w+\(\{appDataPath:\w+\.app\.getPath\("appData"\),buildFlavor:\w+,env:process\.env\}\)\))/g,
        ];
        const matches = patterns.filter((pattern) => [...s.matchAll(pattern)].length === 1);
        if (matches.length !== 1) throw Error('userData initialization contract changed');
        return s.replace(matches[0], '(process.argv.some(arg=>arg.startsWith("--user-data-dir="))||$1)');
      });
      const host = fs.readFileSync(path.join(root, build + 'app-server-host.js'), 'utf8');
      if (
        (
          host.match(
            /(\w+)\?\.authMethod==="chatgpt"\|\|\1\?\.authMethod==="chatgptAuthTokens"\?\1\.authToken\?\?null:null/g,
          ) || []
        ).length !== 2
      )
        throw Error('Missing native external authentication support');
    } else {
      const locate = (term) => find('webview/assets/async', term);
      const folder = 'webview/assets/async/';
      const toolbars = fs
        .readdirSync(path.join(root, folder))
        .filter(
          (f) =>
            f.endsWith('.js') &&
            fs.readFileSync(path.join(root, folder, f)).includes('@container/app-shell-header-toolbar'),
        )
        .map((f) => folder + f);
      renderer({ locate, patch, toolbars, headerPicker: profile.headerPicker });
    }
    const { unpackedFiles, unpackedDirs } = collectSourceUnpackedSets(src);
    const tmp = dst + '.new';
    await createPackageFromStreams(tmp, buildStreams(root, unpackedFiles, unpackedDirs));
    for (const [rel, checksum] of changed)
      if (hash(extractFile(tmp, rel)) !== checksum) throw Error('Packed data mismatch ' + rel);
    fs.renameSync(tmp, dst);
    fs.rmSync(tmp + '.unpacked', { recursive: true, force: true });
    const value = digest(dst);
    if (!windowsLayout) {
      execFileSync('/usr/libexec/PlistBuddy', [
        '-c',
        'Set :ElectronAsarIntegrity:Resources/' + file + ':hash ' + value,
        plist,
      ]);
      if (readIntegrity(plist)['Resources/' + file].hash !== value) throw Error('Failed to update ' + file);
    }
    console.log('  sealed', file, value);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

if (windowsLayout) {
  const status = updateWindowsIntegrityArchives(
    path.join(destApp, 'ChatGPT.exe'),
    source,
    dest,
  );
  console.log('  sealed Windows ASAR integrity:', status);
} else {
  const { packageIntegrity } = await import('./owl-integrity.mjs');
  packageIntegrity(path.dirname(source), path.dirname(dest));
}
