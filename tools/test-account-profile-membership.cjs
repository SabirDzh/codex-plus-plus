const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the registered statistics UI handler only. No desktop process, network
// requests, credentials, or external modules are loaded in this isolated context.
function fixture() {
  let members = [];
  let loads = 0;
  let delay = null;
  const handlers = new Map();
  const accounts = () => members.map(([id, accountId]) => ({ id, accountId }));
  const idle = { start: () => new Promise(()=>{}) };
  const stubs = {
    './trusted-ipc.cjs':require('../hub/trusted-ipc.cjs'),
    './request-guard.cjs':require('../hub/request-guard.cjs'),
    electron: {ipcMain:{handle:(k,v)=>handlers.set(k,v),on(){}},app:{on(){}}},
    './store.cjs': {accounts,setActive(){},publicView:()=>({accounts:accounts().map(a=>({id:a.id}))})},
    './tokens.cjs': {accessTokenFor:async()=> 'fixture-only'},
    './profile.cjs': {mergeProfiles:rows=>({count:rows.length,total:rows.reduce((s,r)=>s+r.stats.n,0)})},
    './gateway.cjs':idle,'./broker-socket.cjs':idle,'./tunnel.cjs':{},
  };
  for (const name of ['login','usage','accounts','routing','provider-main','resets','web-session']) stubs['./'+name+'.cjs']={};
  const context = {
    AbortSignal,
    require(name){assert.ok(Object.hasOwn(stubs,name),'unexpected dependency: '+name);return stubs[name];},
    console:{log(){},warn(){},error(){}},
    fetch:async(_url, options)=>{
      loads++;
      if (delay) { const barrier=delay; delay=null; await barrier; }
      const n = options.headers['ChatGPT-Account-ID']==='new' ? 9 : 1;
      return {ok:true,json:async()=>({profile:{},stats:{n}})};
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../hub/main.cjs'),'utf8'),context);
  const mainFrame = {url:'app://-/'};
  const event = {senderFrame:mainFrame,sender:{mainFrame}};
  return {set:list=>{members=list;},read:()=>handlers.get('codexpp:combined-profile')(event,false),
    loads:()=>loads, pause:()=>{let release;delay=new Promise(resolve=>{release=resolve;});return release;}};
}

test('removing a member updates aggregate display statistics before the cache age expires', async()=>{
  const f=fixture();f.set([['a','alpha'],['b','beta']]);
  assert.equal((await f.read()).count,2);
  assert.equal((await f.read()).count,2);
  assert.equal(f.loads(),2);
  f.set([['a','alpha']]);
  assert.equal((await f.read()).count,1);
});

test('the native slot does not reuse cached display totals for the previous identity', async()=>{
  const f=fixture();f.set([['native','old']]);
  assert.equal((await f.read()).total,1);
  f.set([['native','new']]);
  assert.equal((await f.read()).total,9);
});

test('a late statistics response after sign-out is discarded, not displayed or cached', async()=>{
  const f=fixture();f.set([['a','alpha']]);
  const release=f.pause();
  const pending=f.read();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.loads(),1);
  f.set([]);release();
  const old=await pending;
  assert.equal(old.partial,true);
  assert.equal(old.count,undefined);
  assert.equal((await f.read()).count,undefined);
});
