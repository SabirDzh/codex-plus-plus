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
import { renderer } from './owl-renderer.mjs';
const [srcApp, destApp] = process.argv.slice(2);
const source = fs.realpathSync(path.join(srcApp, 'Contents', 'Resources'));
const dest = fs.realpathSync(path.join(destApp, 'Contents', 'Resources'));
const plist = path.join(dest, '..', 'Info.plist');
if (source === dest || !fs.existsSync(path.join(dest, '..', 'MacOS', 'Codex++-bin')))
  throw Error('A separate Codex++ bundle is required');
const hashes = {
  'app.asar': '5263f5ab0f2f08a8648e47b3b80adeada62d7718b75d894d4cca9b9044e5e86e',
  'webview.asar': 'a2f3c118a012a47870f97351c6d2375cdceff0c477a45e439a3bca4814cb11e1',
};
const hash = (data) => createHash('sha256').update(data).digest('hex');
const digest = (file) => hash(getRawHeader(file).headerString);
const metadata = readIntegrity(path.join(source, '..', 'Info.plist'));
for (const [file, expected] of Object.entries(hashes)) {
  const src = path.join(source, file),
    entry = metadata['Resources/' + file];
  if (hash(fs.readFileSync(src)) !== expected || entry.algorithm !== 'SHA256' || digest(src) !== entry.hash)
    throw Error('Expected official ChatGPT 26.1209.41427 (40556), mismatched ' + file);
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
      patch(find('.vite/build', '.app.setPath("userData"'), (s) =>
        s.replace(
          /(\w+\.app\.setPath\("userData",\(0,\w+\.\w+\)\(\{appDataPath:\w+\.app\.getPath\("appData"\),buildFlavor:\w+,env:process\.env\}\)\))/,
          '(process.argv.some(arg=>arg.startsWith("--user-data-dir="))||$1)',
        ),
      );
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
      renderer({ locate, patch, toolbars });
    }
    const { unpackedFiles, unpackedDirs } = collectSourceUnpackedSets(src);
    const tmp = dst + '.new';
    await createPackageFromStreams(tmp, buildStreams(root, unpackedFiles, unpackedDirs));
    for (const [rel, checksum] of changed)
      if (hash(extractFile(tmp, rel)) !== checksum) throw Error('Packed data mismatch ' + rel);
    fs.renameSync(tmp, dst);
    fs.rmSync(tmp + '.unpacked', { recursive: true, force: true });
    const value = digest(dst);
    execFileSync('/usr/libexec/PlistBuddy', [
      '-c',
      'Set :ElectronAsarIntegrity:Resources/' + file + ':hash ' + value,
      plist,
    ]);
    if (readIntegrity(plist)['Resources/' + file].hash !== value) throw Error('Failed to update ' + file);
    console.log('  sealed', file, value);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

import { packageIntegrity } from './owl-integrity.mjs';
packageIntegrity(path.dirname(source), path.dirname(dest));
