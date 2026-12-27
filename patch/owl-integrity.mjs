// Electron's archive_mac.mm validates the plist dictionary as a whole in
// addition to each archive. Package the new SHA-256 without changing any flags.
import { createHash } from 'node:crypto';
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
// Read the section table directly. The stock macOS otool stub prompts for
// developer tools. Only the single-slice arm64 framework is supported.
export function integrityOffset(fd) {
  const head = Buffer.alloc(32);
  const size = fs.fstatSync(fd).size;
  const invalid = () => { throw Error('Unsupported runtime layout'); };
  if (fs.readSync(fd, head, 0, 32, 0) !== 32 || head.readUInt32LE(0) !== 0xfeedfacf ||
      head.readUInt32LE(4) !== 0x0100000c) invalid();
  const count = head.readUInt32LE(16);
  const bytes = head.readUInt32LE(20);
  if (!count || count > 4096 || bytes > 4 * 1024 * 1024 || bytes + 32 > size) invalid();
  const cmds = Buffer.alloc(bytes);
  if (fs.readSync(fd, cmds, 0, bytes, 32) !== bytes) invalid();
  const name = p => cmds.toString('latin1', p, p + 16).split('\0')[0];
  let at = 0, offset;
  for (let i = 0; i < count; i++) {
    if (at + 8 > bytes) invalid();
    const length = cmds.readUInt32LE(at + 4);
    if (length < 8 || length % 8 || at + length > bytes) invalid();
    if (cmds.readUInt32LE(at) === 0x19) { // LC_SEGMENT_64
      if (length < 72 || length !== 72 + 80 * cmds.readUInt32LE(at + 64)) invalid();
      for (let p = at + 72; p < at + length; p += 80) {
        if (name(p) !== '__asar_integrity') continue;
        if (offset !== undefined || name(at + 8) !== '__DATA_CONST' || name(p + 16) !== '__DATA_CONST' ||
            cmds.readBigUInt64LE(p + 40) !== 66n) invalid();
        offset = cmds.readUInt32LE(p + 48);
        const start = cmds.readBigUInt64LE(at + 40);
        const end = start + cmds.readBigUInt64LE(at + 48);
        if (offset < bytes + 32 || offset < start || offset + 66 > end || end > size) invalid();
      }
    }
    at += length;
  }
  if (at !== bytes || offset === undefined) invalid();
  return offset;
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
  const handle = fs.openSync(dst, verifyOnly ? 'r' : 'r+');
  try {
    const offset = integrityOffset(handle);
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
