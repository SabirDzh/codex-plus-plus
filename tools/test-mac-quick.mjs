import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { integrityOffset } from '../patch/owl-integrity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cxp-install-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  return temp;
}
function sample() {
  const bytes = Buffer.alloc(512);
  bytes.writeUInt32LE(0xfeedfacf);
  bytes.writeUInt32LE(0x0100000c, 4);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(152, 20);
  bytes.writeUInt32LE(0x19, 32);
  bytes.writeUInt32LE(152, 36);
  bytes.write('__DATA_CONST', 40);
  bytes.writeBigUInt64LE(256n, 72);
  bytes.writeBigUInt64LE(256n, 80);
  bytes.writeUInt32LE(1, 96);
  bytes.write('__asar_integrity', 104);
  bytes.write('__DATA_CONST', 120);
  bytes.writeBigUInt64LE(66n, 144);
  bytes.writeUInt32LE(256, 152);
  return bytes;
}
test('finds exactly one bounded arm64 integrity record without Command Line Tools', t => {
  const file = path.join(fixture(t), 'sample');
  const read = bytes => {
    fs.writeFileSync(file, bytes);
    const fd = fs.openSync(file, 'r');
    try { return integrityOffset(fd); } finally { fs.closeSync(fd); }
  };
  assert.equal(read(sample()), 256);
  for (const [at, value] of [[0, 0], [4, 7], [16, 2], [20, 0xffffffff], [36, 0], [40, 0], [80, 10],
    [96, 2], [104, 0], [120, 0], [144, 67], [152, 255], [152, 447]]) {
    const bad = sample();
    bad.writeUInt32LE(value, at);
    assert.throws(() => read(bad), /Unsupported runtime layout/);
  }
  assert.throws(() => read(sample().subarray(0, 128)), /Unsupported runtime layout/);
});

const shell = (title, fn) => test(title, { skip: process.platform === 'win32' }, fn);
function invoke(home, cmd) {
  return spawnSync('/bin/bash', ['-c', 'set -euo pipefail\nsource install/mac/install.sh\nsource install/mac/quick.sh\n' + cmd],
    { cwd: root, encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } });
}
shell('an unexpected image digest stops before mounting or running any downloaded code', t => {
  const home = fixture(t);
  const result = invoke(home, `
    quick_stage="$HOME"
    curl() { echo fixture > "$HOME/ChatGPT.dmg"; }
    hdiutil() { touch "$HOME/mounted"; }
    quick_download
  `);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Контрольная сумма/);
  assert.equal(fs.existsSync(path.join(home, 'mounted')), false);
});
shell('an unmount failure cannot recursively clean the mounted volume', t => {
  const home = fixture(t);
  const result = invoke(home, `
    quick_stage="$HOME/stage"
    quick_mount="$quick_stage/source"
    mkdir -p "$quick_mount"
    hdiutil() { return 1; }
    quick_cleanup
    test -d "$quick_mount"
    hdiutil() { return 0; }
    quick_cleanup
    test ! -d "$quick_stage"
  `);
  assert.equal(result.status, 0, result.stderr);
});
shell('release scripts parse, run without compiler calls and never disable system quarantine', () => {
  for (const name of ['Install.command', 'install/mac/quick.sh', 'install/mac/download-release.sh',
    'tools/package-mac-friend.sh', 'tools/release-mac.sh']) {
    const result = spawnSync('/bin/bash', ['-n', name], { cwd: root });
    assert.equal(result.status, 0, name);
    if (!name.startsWith('tools/')) assert.doesNotMatch(fs.readFileSync(path.join(root, name), 'utf8'),
      /\b(?:xattr|spctl|clang|npm|otool|xcode-select)\b/);
  }
});
