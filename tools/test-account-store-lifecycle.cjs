const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const store = require('../hub/store.cjs');
const api = require('../hub/accounts.cjs');
const native = require('../hub/native.cjs');
const tokens = require('../hub/tokens.cjs');

// No live account file, credential, desktop process, or network endpoint is used.
function fixture(t, state = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexpp-account-lifecycle-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  t.mock.method(store, 'userDataDir', () => root); // also used by archive planning
  const saved = [process.env.USER_DATA_DIR, process.env.CODEX_HOME];
  process.env.USER_DATA_DIR = root; process.env.CODEX_HOME = path.join(root, 'native-fixture');
  t.after(() => {
    for (const [k,v] of [['USER_DATA_DIR',saved[0]], ['CODEX_HOME',saved[1]]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  t.mock.method(native, 'read', () => null);
  t.mock.method(tokens, 'credentialsFor', async id => ({ chatgptAccountId: id }));
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Tests must stay offline'); });
  const account = id => ({id, accountId: id, label: id});
  store.write({version:1, accounts:['a','b','c'].map(account), assignments:{},
    activeAccountId:'a', defaultAccountId:'a', native:{}, ...state});
}

test('removing a secondary account clears its host mappings by value only', t => {
  fixture(t, {assignments:{'host-a':'a','host-b':'b','host-b2':'b','b':'c'}});
  api.logoutCommit('b',null);
  assert.deepEqual(store.read().assignments, {'host-a':'a','b':'c'});
});

test('signing out of a transient account returns to the user-selected default', async t => {
  fixture(t,{activeAccountId:'c',defaultAccountId:'b'});
  const plan = await api.logoutPlan('c');
  assert.equal(plan.next, 'b');
  const view = api.logoutCommit('c',plan.next);
  assert.equal(view.activeAccountId,'b');
  assert.equal(view.defaultAccountId,'b');
});

test('a stale sign-out plan cannot set a removed account as the new default', t => {
  fixture(t,{activeAccountId:'c',defaultAccountId:'b'});
  store.removeAccount('a'); // A different window already removed the planned successor.
  const before = store.read();
  assert.throws(() => api.logoutCommit('c','a'));
  assert.deepEqual(store.read(),before);
});

test('native sign-out clears only native display cache and matching host references', t => {
  fixture(t,{activeAccountId:'c',defaultAccountId:'b',native:{usageAt:17},
    assignments:{desk:'native',laptop:'a',native:'b'}});
  let signedIn = true;
  t.mock.method(native,'read', () => signedIn ? {id:'native',native:true,label:'fixture'} : null);
  t.mock.method(native,'archive', () => { signedIn = false; return true; });
  api.logoutCommit('native',null);
  const data = store.read();
  assert.deepEqual(data.native,{});
  assert.deepEqual(data.assignments,{laptop:'a',native:'b'});
  assert.equal(data.defaultAccountId,'b');
});

for (const [label,bytes] of [
  ['incomplete JSON','{"version":1,"accounts":'],
  ['wrong top-level shape','[]'],
  ['unrecognized accounts shape','{"version":1,"accounts":{},"assignments":{}}']
]) {
  test('a routine selection preserves unreadable account storage: '+label, t => {
    fixture(t); fs.writeFileSync(store.storePath(),bytes);
    assert.throws(() => store.setActive('c'));
    assert.equal(fs.readFileSync(store.storePath(),'utf8'),bytes);
  });
}

test('an absent store still supports first use', t => {
  fixture(t); fs.unlinkSync(store.storePath());
  assert.deepEqual(store.publicView().accounts,[]);
  store.upsertAccount({id:'first',label:'Fixture first'});
  assert.equal(store.publicView().accounts[0].id,'first');
});

test('the public view of a normal fixture only exposes display data', t => {
  fixture(t,{accounts:[{id:'one',label:'Fixture',accessToken:'test-only-private-sentinel',
    refreshToken:'test-only-private-sentinel'}]});
  const view=JSON.stringify(store.publicView());
  assert.ok(view.includes('Fixture'));
  assert.equal(view.includes('test-only-private-sentinel'),false);
});

test('a later manual selection is not undone by an older pending sign-out', t => {
  fixture(t,{activeAccountId:'c',defaultAccountId:'c'});
  // The pending plan had chosen A. A second window then explicitly chose B.
  store.setActive('b'); store.setPreferred('b');
  const before = store.read();
  assert.throws(() => api.logoutCommit('c','a'),/changed/i);
  assert.deepEqual(store.read(),before);
});

test('native local metadata is cleared if the host completed sign-out before the UI callback', t => {
  fixture(t,{activeAccountId:'native',defaultAccountId:'native',native:{usageAt:17},
    assignments:{desk:'native',home:'b'}});
  // native.read() returns null by default: only saved local display data remains.
  api.logoutCommit('native',null);
  const state = store.read();
  assert.deepEqual(state.native,{});
  assert.deepEqual(state.assignments,{home:'b'});
  assert.notEqual(state.defaultAccountId,'native');
  assert.notEqual(state.activeAccountId,'native');
});

for (const [label,data] of [
  ['non-object account row',{version:1,accounts:[null]}],
  ['unsupported future version',{version:2,accounts:[{id:'one'}]}]
]) test('routine selection leaves this file unchanged: '+label, t => {
  fixture(t);
  const bytes=JSON.stringify(data); fs.writeFileSync(store.storePath(),bytes);
  assert.throws(() => store.setActive('a'),e=>e.code==='CODEXPP_ACCOUNT_STORE_UNREADABLE');
  assert.equal(fs.readFileSync(store.storePath(),'utf8'),bytes);
});

test('the public read error is actionable and does not echo any stored text', t => {
  fixture(t); fs.writeFileSync(store.storePath(), 'invalid fixture-only-private-marker');
  const view = store.publicView();
  assert.deepEqual(view.accounts,[]);
  assert.ok(view.storageError);
  assert.ok(!JSON.stringify(view).includes('fixture-only-private-marker'));
});

test('a valid older store keeps unrecognized metadata while changing selection', t => {
  fixture(t); fs.writeFileSync(store.storePath(),JSON.stringify({accounts:[{id:'a'}],customMetadata:{display:17}}));
  store.setActive('a');
  assert.deepEqual(store.read().customMetadata,{display:17});
});

test('changing native sign-in invalidates cached display status for the old identity', t => {
  fixture(t,{accounts:[]});
  let who='alpha';
  t.mock.method(native,'read',()=>({id:'native',native:true,accountId:who}));
  store.updateAccount('native',{usageError:'Previous fixture status'});
  assert.equal(store.publicView().accounts[0].usageError,'Previous fixture status');
  who='beta';
  assert.equal(store.publicView().accounts[0].usageError,null);
});

test('finishing a pending status refresh cannot attach its result to a replacement native identity', async t => {
  fixture(t,{accounts:[]});
  let who='alpha', release, started;
  const waiting = new Promise(resolve=>{started=resolve;});
  const barrier = new Promise(resolve=>{release=resolve;});
  t.mock.method(native,'read',()=>({id:'native',native:true,accountId:who}));
  t.mock.method(tokens,'accessTokenFor',async()=> 'fixture-only');
  t.mock.method(require('../hub/probe.cjs'),'readUsage',async()=>{
    started(); await barrier;
    return new Map([['native',{usedPercent:17,usageAt:1,windowMins:300}]]);
  });
  const result = require('../hub/usage.cjs').refreshAll({force:true});
  await waiting; who='beta'; release();
  const view=await result;
  assert.equal(view.accounts[0].accountId,'beta');
  assert.equal(view.accounts[0].usedPercent,null);
});
