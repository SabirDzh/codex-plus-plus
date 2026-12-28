// Synthetic renderer tests only: this file never loads Electron, creates an account,
 // touches a user profile, or makes a network request.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../hub/providers-ui.js', import.meta.url), 'utf8');
const accountSrc = readFileSync(new URL('../hub/renderer-accounts-submenu.js', import.meta.url), 'utf8');
class FakeNode {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.textContent = '';
    this.className = '';
    this.classList = { toggle: () => {}, add: () => {}, remove: () => {} };
    this.valid = true;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n instanceof FakeNode) n.parentNode = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    for (const n of this.children) if (n instanceof FakeNode) n.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type, detail = {}) {
    const e = {
      target: this, type, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {}, ...detail,
    };
    for (const fn of this.listeners.get(type) ?? []) fn(e);
    return e;
  }
  scrollIntoView() {}
  focus() { this.focused = true; }
  reportValidity() { return this.valid; }
  getRootNode() { return this.root; }
}
class FakeOption extends FakeNode {
  constructor(text, value) {
    super('option'); this.textContent = text; this.value = value;
  }
}
const all = node => [node, ...node.children.filter(x=>x instanceof FakeNode).flatMap(all)];
const text = node => all(node).map(n => n.textContent).join(' ');
const clone = value => structuredClone(value);
const model = {
  id:'synthetic', label:'Example', enabled:false, supported:false,
  efforts:[], defaultEffort:null, protocol:'chat', contextWindow:4096,
};
const preset = {
  name:'Example connection', endpoint:'https://example.invalid/api', supported:true, protocol:'chat', models:[model],
};
const connection = {
  id:'synthetic-id', providerId:'opencode-go', label:'Example connection',
  endpoint:preset.endpoint, enabled:true, hasKey:false, models:[model], status:'untested',
};
function makeView(connections=[]) {
  return clone({ connections, preferred:{}, presets:{'opencode-go':preset}, registry:{revision:'example123456'},
    conversationSending:{available:false,reason:'synthetic disabled'} });
}
const tick = () => new Promise(r=>setImmediate(r));
async function settle(){ await tick(); await tick(); }
function deferred(){ let resolve; const promise=new Promise(r=>resolve=r);return {promise,resolve}; }
function mount(handle, confirmDiscard=()=>true) {
  const tags = {
    status:'div', 'catalog-info':'span', 'conversation-status':'p', cards:'div', models:'div',
    provider:'select', endpoint:'input', label:'input', 'provider-note':'p',
    editor:'section', 'edit-title':'h2', 'api-key':'input', enabled:'input',
    form:'form', 'usage-cards':'div', add:'button', cancel:'button', discover:'button',
    'add-model':'button', 'refresh-registry':'button', 'refresh-usage':'button',
    'usage-tab':'button', 'connections-tab':'button', connections:'section',
    usage:'section', save:'button', finish:'button', 'retry-view':'button',
  };
  const nodes = Object.fromEntries(Object.entries(tags).map(([id,tag])=>[id,new FakeNode(tag,id)]));
  nodes.editor.hidden = true;
  nodes.usage.hidden = true;
  const dialog = new FakeNode('dialog');
  nodes.finish.root = {host:{closest:()=>dialog}};
  let closed = false;
  nodes.finish.onclick = () => { closed = true; dialog.emit('close'); };
  const calls=[];
  const context={
    document: {
      getElementById:id=>nodes[id]??null, createElement:tag=>new FakeNode(tag),
      querySelectorAll:selector=>{
        // The renderer uses a simple comma-separated selector for form controls.
        const allowed = selector.split(',').map(s=>s.trim().toUpperCase());
        return [...new Set(Object.values(nodes).flatMap(all))].filter(n=>allowed.includes(n.tagName));
      },
    },
    window:{providers:{call:async (method,...args)=>{
      calls.push(method);
      const value = await handle(method,...args);
      if (value && value.ok===false) return value;
      return {ok:true,data:clone(value)};
    }}},
    Option:FakeOption,
    structuredClone,
    confirm:confirmDiscard,
  };
  vm.runInNewContext(src,context);
  return {nodes, dialog, calls, closed:()=>closed};
}
const submit = ui => ui.nodes.form.onsubmit({preventDefault(){}});

test('invalid form blocks both save and save+verification', async()=>{
  const ui=mount(method=>{
    if(method==='view') return makeView();
    if(method==='save') return makeView([connection]);
    if(method==='discover') return makeView([{...connection,status:'ready'}]);
    throw Error('unexpected');
  });
  await settle(); ui.nodes.add.onclick();
  ui.nodes.form.valid=false;
  await submit(ui); await ui.nodes.discover.onclick(); await settle();
  assert.deepEqual(ui.calls,['view']);
});

test('pending operation locks inputs and rejects overlapping mutation, retaining originally disabled controls',async()=>{
  const pending=deferred();
  const ui=mount(method=>{
    if(method==='view')return makeView();
    if(method==='save')return pending.promise;
    throw Error('unexpected');
  });
  await settle(); ui.nodes.add.onclick();
  const disabled=all(ui.nodes.models).filter(n=>n.tagName==='INPUT').find(n=>n.type==='checkbox');
  assert.equal(disabled.disabled,true);
  submit(ui); await tick();
  assert.equal(ui.nodes.label.disabled,true);
  assert.equal(ui.nodes.provider.disabled,true);
  submit(ui); await tick();
  assert.deepEqual(ui.calls,['view','save']);
  pending.resolve(makeView([connection])); await settle();
  assert.equal(ui.nodes.label.disabled,false);
  const restored=all(ui.nodes.models).filter(n=>n.tagName==='INPUT').find(n=>n.type==='checkbox');
  assert.equal(restored.disabled,true);
});

test('save is committed before failed verification; status and local readback distinguish the result',async()=>{
  let committed=false;
  const ui=mount(method=>{
    if(method==='view')return makeView(committed?[{...connection,status:'offline'}]:[]);
    if(method==='save'){committed=true;return makeView([connection]);}
    if(method==='discover')return {ok:false,error:'synthetic sensitive error marker'};
    throw Error('unexpected');
  });
  await settle(); ui.nodes.add.onclick();
  ui.nodes['api-key'].value='synthetic-unsaved';
  await ui.nodes.discover.onclick(); await settle();
  assert.deepEqual(ui.calls,['view','save','discover','view']);
  assert.equal(ui.nodes['api-key'].value,'');
  assert.match(ui.nodes.status.textContent,/saved.*verif.*fail/i);
  assert.doesNotMatch(ui.nodes.status.textContent,/sensitive error marker/);
  assert.match(text(ui.nodes.cards),/Unavailable/);
});

test('discard via close, changed preset, endpoint or tab clears unsaved key',async()=>{
  const ui=mount(method=>{
    if(method==='view')return makeView();
    if(method==='usage')return {providers:makeView(),native:[]};
    throw Error('unexpected');
  });
  await settle(); ui.nodes.add.onclick();
  ui.nodes['api-key'].value='synthetic-key'; ui.nodes.cancel.onclick();
  assert.equal(ui.nodes['api-key'].value,'');
  ui.nodes.add.onclick(); ui.nodes['api-key'].value='synthetic-key';
  ui.nodes.provider.onchange();
  assert.equal(ui.nodes['api-key'].value,'');
  ui.nodes['api-key'].value='synthetic-key'; ui.nodes.endpoint.emit('input');
  assert.equal(ui.nodes['api-key'].value,'');
  ui.nodes['api-key'].value='synthetic-key'; await ui.nodes['usage-tab'].onclick(); await settle();
  assert.equal(ui.nodes['api-key'].value,'');
});

test('dialog cancel is blocked during pending save and close clears the key',async()=>{
  const pending=deferred();
  const ui=mount(method=>{
    if(method==='view')return makeView();
    if(method==='save')return pending.promise;
    throw Error('unexpected');
  });
  await settle(); ui.nodes.add.onclick();
  ui.nodes['api-key'].value='synthetic-key';
  submit(ui); await tick();
  assert.equal(ui.dialog.emit('cancel').defaultPrevented,true);
  ui.nodes.finish.onclick({preventDefault(){}});
  assert.equal(ui.closed(),false);
  pending.resolve(makeView([connection])); await settle();
  ui.nodes['api-key'].value='new-draft'; ui.nodes.finish.onclick({preventDefault(){}});
  assert.equal(ui.closed(),true);
  assert.equal(ui.nodes['api-key'].value,'');
});

test('failed initial read leaves mutation controls unavailable and allows local retry',async()=>{
  let failed=true;
  const ui=mount(method=>{
    assert.equal(method,'view');
    if(failed)return {ok:false,error:'synthetic sensitive message'};
    return makeView();
  });
  await settle();
  assert.equal(ui.nodes.add.disabled,true);
  assert.doesNotThrow(()=>ui.nodes.add.onclick());
  assert.equal(ui.nodes.editor.hidden,true);
  assert.equal(ui.nodes['retry-view'].hidden,false);
  assert.doesNotMatch(ui.nodes.status.textContent,/sensitive message/);
  failed=false; await ui.nodes['retry-view'].onclick(); await settle();
  assert.equal(ui.nodes.add.disabled,false);
  assert.equal(ui.nodes['retry-view'].hidden,true);
});

test('ambiguous newly saved connection is not automatically verified',async()=>{
  const ui=mount(method=>{
    if(method==='view')return makeView();
    if(method==='save')return makeView([connection,{...connection,id:'other-id'}]);
    if(method==='discover')return makeView([{...connection,status:'ready'}]);
    throw Error('unexpected');
  });
  await settle(); ui.nodes.add.onclick(); await ui.nodes.discover.onclick(); await settle();
  assert.deepEqual(ui.calls,['view','save']);
  assert.match(ui.nodes.status.textContent,/saved.*(could not|ambiguous|identify)/i);
});

test('account menu does not invoke an action on pointerdown or untrusted click',()=>{
  const name=/function onAccountClick\(event\)/.test(accountSrc)?'onAccountClick':'onPointerDownOutsidePanel';
  const match=new RegExp('function '+name+'\\(event\\) \\{[\\s\\S]*?\\n  \\}').exec(accountSrc);
  assert.ok(match,'account interaction handler present');
  const actions=[];
  class Target {
    closest(s){
      if(s.includes('logout'))return {dataset:{cxpAccountLogout:'synthetic'}};
      return null;
    }
  }
  const context={
    Element:Target,isOpen:true,panel:{classList:{contains:()=>true},contains:()=>true},
    doLogout:id=>actions.push('logout:'+id),doSelect:id=>actions.push('select:'+id),
  };
  const handler=vm.runInNewContext(match[0]+';'+name,context);
  const makeEvent=(type,button,isTrusted)=>({
    type,button,isTrusted,isPrimary:true,target:new Target(),
    preventDefault(){},stopPropagation(){},stopImmediatePropagation(){},
  });
  handler(makeEvent('pointerdown',0,true));
  handler(makeEvent('pointerdown',2,true));
  handler(makeEvent('click',0,false));
  handler(makeEvent('click',2,true));
  assert.deepEqual(actions,[]);
  assert.match(accountSrc,/addEventListener\('click', onAccountClick, true\)/);
});


test('external conversation controls stay absent even for a previously successful check',async()=>{
  const ui=mount(method=>{
    if(method==='view')return makeView([{...connection,status:'ready'}]);
    if(method==='usage')return {providers:makeView([{...connection,status:'ready'}]),native:[]};
    throw Error('unexpected: '+method);
  });
  await settle();
  assert.match(ui.nodes['conversation-status'].textContent,/conversation sending is disabled/i);
  assert.match(text(ui.nodes.cards),/Last check passed/);
  assert.doesNotMatch(text(ui.nodes.cards),/Use this connection|Automatic selection/);
  await ui.nodes['usage-tab'].onclick(); await settle();
  assert.doesNotMatch(text(ui.nodes['usage-cards']),/Use this connection|Automatic selection/);
  assert.deepEqual(ui.calls,['view','usage']);
});

test('provider UI parses in its actual source-only injection wrapper',()=>{
  const wrapper = readFileSync(new URL('../patch/owl-renderer.mjs', import.meta.url), 'utf8');
  const begin=wrapper.indexOf('function providerDialog()');
  const end=wrapper.indexOf('export function settings',begin);
  assert.ok(begin>=0 && end>begin);
  const generator=wrapper.slice(begin,end).replace('import.meta.url',JSON.stringify(import.meta.url));
  const assets=Object.fromEntries(['providers.html','providers.css','providers-ui.js'].map(name=>[
    name,readFileSync(new URL('../hub/'+name,import.meta.url),'utf8'),
  ]));
  const context={URL,fs:{readFileSync(url){
    const name=url.pathname.split('/').pop();
    assert.ok(Object.hasOwn(assets,name),'unexpected source asset');
    return assets[name];
  }}};
  const injected=vm.runInNewContext(generator+'\nproviderDialog()',context);
  assert.doesNotThrow(()=>new vm.Script(injected));
});

test('forced host close during save suppresses stale completion and follow-on verify',async()=>{
  const pending=deferred();
  const ui=mount(method=>{
    if(method==='view')return makeView();
    if(method==='save')return pending.promise;
    if(method==='discover')return makeView([{...connection,status:'ready'}]);
    throw Error('unexpected');
  });
  await settle(); ui.nodes.add.onclick(); ui.nodes['api-key'].value='synthetic-draft';
  ui.nodes.discover.onclick(); await tick();
  const oldStatus=ui.nodes.status.textContent;
  ui.dialog.open=false;
  // Native dialog.close() changes open immediately but dispatches close later.
  pending.resolve(makeView([connection])); await settle();
  ui.dialog.emit('close');
  await settle();
  assert.deepEqual(ui.calls,['view','save']);
  assert.equal(ui.nodes.editor.hidden,true);
  assert.equal(ui.nodes['api-key'].value,'');
  assert.equal(ui.nodes.status.textContent,oldStatus);
});

test('forced host close during failed verification prevents local reread and stale status',async()=>{
  const pending=deferred();
  const ui=mount(method=>{
    if(method==='view')return makeView([connection]);
    if(method==='save')return makeView([connection]);
    if(method==='discover')return pending.promise;
    throw Error('unexpected');
  });
  await settle();
  const refresh=all(ui.nodes.cards).find(n=>n.tagName==='BUTTON'&&n.textContent==='Refresh models');
  refresh.onclick(); await tick();
  ui.dialog.open=false; ui.dialog.emit('close');
  const oldStatus=ui.nodes.status.textContent;
  pending.resolve({ok:false,error:'synthetic failure'}); await settle();
  assert.deepEqual(ui.calls,['view','discover']);
  assert.equal(ui.nodes.editor.hidden,true);
  assert.equal(ui.nodes.status.textContent,oldStatus);
});

test('delete acknowledgement with connection still present must not claim deletion',async()=>{
  assert.match(src,/Sending external conversations remains disabled in this revision/);
  assert.doesNotMatch(src,/cannot continue until it is reconnected/);
  const ui=mount(method=>{
    if(method==='view'||method==='remove')return makeView([connection]);
    throw Error('unexpected');
  });
  await settle();
  const remove=all(ui.nodes.cards).find(n=>n.tagName==='BUTTON'&&n.textContent==='Delete connection');
  await remove.onclick(); await settle();
  assert.deepEqual(ui.calls,['view','remove']);
  assert.match(text(ui.nodes.cards),/Example connection/);
  assert.match(ui.nodes.status.textContent,/not confirmed|could not confirm/i);
  assert.doesNotMatch(ui.nodes.status.textContent,/^Connection deleted\./);
});

test('close during initial read never attaches stale response or retries',async()=>{
  const pending=deferred();
  const ui=mount(method=>{assert.equal(method,'view');return pending.promise;});
  await tick(); ui.dialog.open=false; ui.dialog.emit('close');
  pending.resolve(makeView([connection])); await settle();
  assert.equal(ui.nodes.cards.children.length,0);
  assert.doesNotMatch(ui.nodes.status.textContent,/loaded/i);
  ui.nodes['retry-view'].onclick(); await settle();
  assert.deepEqual(ui.calls,['view']);
});

test('tabs use manual keyboard activation, do not make requests on arrow focus',async()=>{
  const ui=mount(method=>{ if(method==='view')return makeView();throw Error('unexpected'); });
  await settle();
  assert.equal(ui.nodes.connections.hidden,false);
  assert.equal(ui.nodes.usage.hidden,true);
  const arrow=ui.nodes['connections-tab'].emit('keydown',{key:'ArrowRight'});
  assert.equal(arrow.defaultPrevented,true);
  assert.equal(ui.nodes['usage-tab'].focused,true);
  assert.equal(ui.nodes.usage.hidden,true);
  const home=ui.nodes['usage-tab'].emit('keydown',{key:'Home'});
  assert.equal(home.defaultPrevented,true);
  assert.equal(ui.nodes['connections-tab'].focused,true);
  assert.deepEqual(ui.calls,['view']);
});

test('account selection failure never displays raw backend error text',async()=>{
  const match=/async function doSelect\(accountId\) \{[\s\S]*?\n  \}/.exec(accountSrc);
  assert.ok(match,'account selection handler present');
  const errors=[];
  const context={__codexpp:{},__cxpActivate:async()=>{throw Error('synthetic-private-backend-detail')},
    hidePanel:()=>assert.fail('closed despite failure'),closeMenu:()=>assert.fail('closed despite failure'),
    showError:value=>errors.push(value)};
  const handler=vm.runInNewContext(match[0]+';doSelect',context);
  await handler('synthetic');
  assert.equal(errors.length,1);
  assert.doesNotMatch(errors[0],/synthetic-private-backend-detail/);
});

test('refused discard and cancel preserve unsaved draft and never make a request',async()=>{
  const ui=mount(method=>{assert.equal(method,'view');return makeView([connection]);},()=>false);
  await settle(); ui.nodes.add.onclick(); ui.nodes['api-key'].value='synthetic-draft';
  ui.nodes.form.emit('input');
  assert.equal(ui.dialog.emit('cancel').defaultPrevented,true);
  ui.nodes.finish.onclick({preventDefault(){}});
  ui.nodes.cancel.onclick();
  await ui.nodes['usage-tab'].onclick();
  await ui.nodes['refresh-registry'].onclick();
  const remove=all(ui.nodes.cards).find(n=>n.tagName==='BUTTON'&&n.textContent==='Delete connection');
  await remove.onclick(); await settle();
  assert.deepEqual(ui.calls,['view']);
  assert.equal(ui.closed(),false);
  assert.equal(ui.nodes.editor.hidden,false);
  assert.equal(ui.nodes['api-key'].value,'synthetic-draft');
  assert.equal(ui.nodes.connections.hidden,false);
  assert.equal(ui.nodes.usage.hidden,true);
});
