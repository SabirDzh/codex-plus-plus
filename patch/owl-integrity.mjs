// Electron's archive_mac.mm validates the plist dictionary as a whole in
// addition to each archive. Package the new SHA-256 without changing any flags.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readIntegrity } from './mac-integrity.mjs';
function tableHash(dir) {
  const values = readIntegrity(path.join(dir, 'Info.plist'));
  const hash = createHash('sha256');
  for (const name of Object.keys(values).sort()) {
    const { algorithm, hash: digest } = values[name];
    if (algorithm !== 'SHA256' || !/^[0-9a-f]{64}$/.test(digest)) throw Error('Invalid integrity entry');
    hash.update(name).update(algorithm).update(digest);
  }
  return hash.digest();
}
export function packageIntegrity(source, destination, verifyOnly = false) {
  const file = (base) =>
    fs.realpathSync(path.join(base, 'Frameworks/Codex Framework.framework/Codex Framework'));
  const src = file(source),
    dst = file(destination);
  if (
    !dst.startsWith(fs.realpathSync(destination) + '/Frameworks/') ||
    src === dst ||
    fs.statSync(dst).nlink !== 1
  )
    throw Error('Expected an independent copy of the Codex framework');
  const layout = execFileSync('/usr/bin/otool', ['-l', dst], { encoding: 'utf8' });
  const slots = [
    ...layout.matchAll(
      /sectname __asar_integrity\s+segname __DATA_CONST\s+addr \S+\s+size 0x0*42\s+offset (\d+)/g,
    ),
  ];
  if (slots.length !== 1) throw Error('Unsupported runtime layout');
  const offset = Number(slots[0][1]);
  const handle = fs.openSync(dst, verifyOnly ? 'r' : 'r+');
  try {
    const slot = Buffer.alloc(66);
    const expected = tableHash(destination);
    if (fs.readSync(handle, slot, 0, 66, offset) !== 66 || slot[32] !== 1 || slot[33] !== 1)
      throw Error('Expected a sealed v1 integrity table');
    if (!slot.subarray(34).equals(expected)) {
      if (verifyOnly || !slot.subarray(34).equals(tableHash(source)))
        throw Error('Unexpected integrity digest');
      fs.writeSync(handle, expected, 0, 32, offset + 34);
    }
    const check = Buffer.alloc(32);
    if (fs.readSync(handle, check, 0, 32, offset + 34) !== 32 || !check.equals(expected))
      throw Error('Integrity verification failed');
    console.log('  verified both archive entries and framework digest');
  } finally {
    fs.closeSync(handle);
  }
}
