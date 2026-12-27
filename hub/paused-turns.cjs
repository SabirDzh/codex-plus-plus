'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { writePrivateJSON } = require('./private-json.cjs');

const validThread = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const validTurn = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const identity = account => account?.accountId
  ? createHash('sha256').update(account.accountId).digest('hex') : null;

// Only the main process writes these bookmarks. A bookmark cannot initiate
// work, reconstruct an input or grant a permission.
function bookmarks(dir) {
  const file = path.join(dir, 'paused-turns.json');
  let entries;
  function read() {
    if (entries) return entries;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.items)) throw Error('Invalid bookmark store');
      entries = new Map(data.items.filter(row => validThread(row?.thread) && validThread(row.key) &&
        validTurn(row.turn) && ['limited', 'quota'].includes(row.kind) &&
        /^[a-f0-9]{64}$/.test(row.source)).map(row => [row.thread, row]));
    } catch (e) {
      if (e.code !== 'ENOENT') throw Error('Cannot read pause bookmarks');
      entries = new Map();
    }
    return entries;
  }
  function commit(next) {
    while (next.size > 256) next.delete(next.keys().next().value);
    writePrivateJSON(file, { version: 1, items: [...next.values()] });
    entries = next;
  }
  return {
    get(thread) { return read().get(thread); },
    save(thread, turn, kind, account) {
      const source = identity(account);
      if (!validThread(thread) || !validTurn(turn) || !source || !['quota', 'limited'].includes(kind)) return false;
      const next = new Map(read());
      if (next.get(thread)?.turn === turn) return false;
      next.delete(thread);
      next.set(thread, { thread, turn, kind, source, key: randomUUID() });
      commit(next);
      return true;
    },
    remove(thread, key) {
      if (!key || read().get(thread)?.key !== key) return false;
      const next = new Map(read());
      next.delete(thread);
      commit(next);
      return true;
    },
  };
}
module.exports = { bookmarks, validThread, identity };
