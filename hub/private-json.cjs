'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Keep the replacement on the same filesystem. Never reuse a previous
// process's temporary file, permissions, or symlink.
function writePrivateJSON(target, value) {
  const bytes = JSON.stringify(value, null, 2) + '\n';
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw Error('Expected a regular settings file');
  const temp = target + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

module.exports = { writePrivateJSON };
