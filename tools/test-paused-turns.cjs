const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { bookmarks } = require('../hub/paused-turns.cjs');

const account = { accountId: 'private-id', email: 'private@example.test', accessToken: 'private-auth' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxp-bookmarks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, thread: randomUUID(), file: path.join(dir, 'paused-turns.json'), store: bookmarks(dir) };
}
test('bookmarks survive a restart and contain no prompt, credentials or raw account data', t => {
  const { dir, thread, file, store } = fixture(t);
  assert.equal(store.save(thread, 'turn-one', 'quota', account), true);
  assert.equal(store.save(thread, 'turn-one', 'quota', account), false);
  assert.deepEqual(bookmarks(dir).get(thread), store.get(thread));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const bytes = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(bytes, /private|@|[Tt]oken|prompt/);
  assert.deepEqual(Object.keys(JSON.parse(bytes).items[0]).sort(), ['key', 'kind', 'source', 'thread', 'turn']);
  const old = store.get(thread);
  assert.ok(store.save(thread, 'turn-two', 'limited', account));
  assert.equal(store.remove(thread, old.key), false);
  assert.equal(bookmarks(dir).get(thread).turn, 'turn-two');
  assert.equal(store.remove(thread, store.get(thread).key), true);
  assert.equal(bookmarks(dir).get(thread), undefined);
});
test('invalid input and a damaged bookmark file are never written over', t => {
  const { dir, thread, file, store } = fixture(t);
  assert.equal(store.save('../other', 'turn', 'quota', account), false);
  assert.equal(store.save(thread, 'turn', 'unknown', account), false);
  assert.equal(store.save(thread, 'a private prompt', 'quota', account), false);
  assert.equal(store.save(thread, '', 'quota', account), false);
  assert.equal(store.save(thread, 'turn', 'limited', {}), false);
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(file, '{invalid');
  assert.throws(() => bookmarks(dir).save(thread, 'turn', 'quota', account), /Cannot read/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{invalid');
});
