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
  images:false, tools:true, requestProfile:null,
};
const preset = {
  // This address is fixture metadata only; mount() never issues a network request.
  name:'Example connection', endpoint:'http://localhost:1/api', supported:true, local:true, opencode:false,
  protocol:'chat', note:'', models:[model],
};
const connection = {
  id:'synthetic-id', providerId:'opencode-go', label:'Example connection',
  endpoint:preset.endpoint, enabled:true, hasKey:false, models:[model], status:'untested', checkedAt:null,
};
function makeView(connections=[]) {
  return clone({ version:1, connections, preferred:{}, presets:{'opencode-go':preset}, registry:{revision:'e'.repeat(40),updatedAt:null},
    efforts:['none','minimal','low','medium','high','xhigh','max','ultra'],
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
    URL,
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
  assert.equal(disabled.disabled,true);
  assert.equal(ui.nodes.editor.hidden,true);
  assert.equal(ui.nodes.discover.disabled,true);
});

test('new settings save remains local even when a key is entered; live verification stays disabled',async()=>{
  const ui=mount(method=>{
    if(method==='view')return makeView();
    if(method==='save')return makeView([{...connection,hasKey:true}]);
    throw Error('unexpected network or other operation');
  });
  await settle(); ui.nodes.add.onclick();
  ui.nodes['api-key'].value='synthetic-unsaved';
  assert.equal(ui.nodes.discover.disabled,true);
  await ui.nodes.discover.onclick(); await settle();
  assert.deepEqual(ui.calls,['view']);
  assert.equal(ui.nodes['api-key'].value,'synthetic-unsaved');
  await submit(ui);await settle();
  assert.deepEqual(ui.calls,['view','save']);
  assert.equal(ui.nodes['api-key'].value,'');
  assert.match(ui.nodes.status.textContent,/new local settings saved.*verification.*disabled/i);
  assert.equal(ui.nodes.editor.hidden,true);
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
  await settle(); ui.nodes.add.onclick(); await submit(ui); await settle();
  assert.deepEqual(ui.calls,['view','save']);
  assert.match(ui.nodes.status.textContent,/save not confirmed.*(could not|ambiguous|identify)/i);
});

test('supplementary account menus expose no selection, logout, protection mutation or stock row hiding',()=>{
  assert.doesNotMatch(accountSrc,/__cxpActivate|__cxpSignOut|protect-accounts|onAccountClick|data-cxp-account-row-hidden|routingView/);
  assert.doesNotMatch(src, /native-select|Use this account/);
});

test('external conversation controls stay absent even for a previously successful check',async()=>{
  const ui=mount(method=>{
    if(method==='view')return makeView([{...connection,status:'ready',checkedAt:1}]);
    if(method==='usage')return {providers:makeView([{...connection,status:'ready',checkedAt:1}]),native:[]};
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
  submit(ui); await tick();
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

test('disabled refresh controls never invoke IPC even with a cached stale card and forced host close',async()=>{
  const ui=mount(method=>{assert.equal(method,'view');return makeView([connection]);});
  await settle();
  const refresh=all(ui.nodes.cards).find(n=>n.tagName==='BUTTON'&&n.textContent==='Refresh models');
  assert.equal(refresh.disabled,true);
  const oldStatus=ui.nodes.status.textContent;
  await refresh.onclick();await settle();
  ui.dialog.open=false; ui.dialog.emit('close');
  await refresh.onclick();await settle();
  assert.deepEqual(ui.calls,['view']);
  assert.equal(ui.nodes.editor.hidden,true);
  assert.equal(ui.nodes.status.textContent,oldStatus);
});

test('existing deletion is unavailable without an authoritative connection revision',async()=>{
  const ui=mount(method=>{assert.equal(method,'view');return makeView([connection]);});
  await settle();
  const remove=all(ui.nodes.cards).find(n=>n.tagName==='BUTTON'&&n.textContent==='Delete connection');
  assert.equal(remove.disabled,true);
  assert.match(remove.title,/authoritative connection revision/i);
  await remove.onclick();await settle();
  assert.deepEqual(ui.calls,['view']);
  assert.match(text(ui.nodes.cards),/Example connection/);
  assert.doesNotMatch(ui.nodes.status.textContent,/Connection deleted/);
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

test('account read failure clears stale records and never displays raw backend error text',async()=>{
  const match=/async function refreshPanel\(force = false\) \{[\s\S]*?\n  \}/.exec(accountSrc);
  assert.ok(match);
  const panel={children:[{fixture:'stale'}],replaceChildren(){this.children=[]},append(node){this.children.push(node)}};
  const calls=[];
  let supplied=()=>{throw Error('synthetic-private-backend-detail')};
  const context={isOpen:true,refreshToken:0,lastSignature:'',panel,ensurePanel:()=>panel,positionPanel(){},
    __codexpp:{accountsSync(){calls.push('read');return supplied()},owl(){assert.fail('mutation must not be invoked')}},
    el:(tag,cls,text)=>({tag,cls,text}),makeAccountCard:account=>({account})};
  const refresh=vm.runInNewContext(match[0]+';refreshPanel',context);
  await refresh(true);
  assert.equal(panel.children.length,1);
  assert.match(panel.children[0].text,/неизвестно/i);
  assert.doesNotMatch(panel.children[0].text,/synthetic-private-backend-detail|Нет подключённых аккаунтов/);
  supplied=()=>({storageError:'fixture-private',accounts:[{id:'fixture-stale'}]});
  await refresh(true);
  assert.equal(panel.children.length,1);
  assert.match(panel.children[0].text,/неизвестно/i);
  supplied=()=>({accounts:[{id:'fixture'},{id:'fixture'}]});
  await refresh(true);
  assert.equal(panel.children.length,1);
  assert.match(panel.children[0].text,/неизвестно/i);
  supplied=()=>({accounts:[{id:'fixture-current'}],protection:true});
  await refresh(true);
  assert.equal(panel.children.length,2);
  assert.equal(panel.children[1].account.id,'fixture-current');
  assert.deepEqual(calls,['read','read','read','read']);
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

test('unchanged or malformed new-save acknowledgement is not confirmation',async()=>{
  let requested;
  const ui=mount((method,input)=>{
    if(method==='view')return makeView([connection]);
    if(method==='save'){requested=clone(input);return makeView([connection]);}
    throw Error('unexpected');
  });
  await settle();ui.nodes.add.onclick();
  ui.nodes.enabled.checked=false;
  await submit(ui);await settle();
  assert.equal(requested.id,null);
  assert.equal(requested.enabled,false);
  assert.deepEqual(ui.calls,['view','save']);
  assert.match(ui.nodes.status.textContent,/not confirmed|could not confirm|unknown/i);
  assert.doesNotMatch(ui.nodes.status.textContent,/^Saved\.|New local settings saved/);
  const bad=mount(method=>method==='view'?makeView():null);
  await settle();bad.nodes.add.onclick();await submit(bad);await settle();
  assert.match(bad.nodes.status.textContent,/unknown|not confirmed/i);
  assert.doesNotMatch(bad.nodes.status.textContent,/^Saved\.|New local settings saved/);
});

test('text-edited model values reach a submit before blur',async()=>{
  let requested;
  const ui=mount((method,input)=>{
    if(method==='view')return makeView();
    if(method==='save'){requested=clone(input);return makeView([{...connection,models:input.models}]);}
    throw Error('unexpected');
  });
  await settle();ui.nodes.add.onclick();
  const field=all(ui.nodes.models).find(n=>n.tagName==='INPUT'&&n.value===model.id);
  field.value='fixture-unblurred';field.emit('input');
  await submit(ui);await settle();
  assert.equal(requested.models[0].id,'fixture-unblurred');
});

test('malformed or ambiguous local views remain unavailable',async()=>{
  const malformed = [
    {...makeView(),presets:'invalid'},makeView([connection,connection]), {...makeView(),version:2},
    {...makeView(),preferred:{constructor:'fixture'}}, {...makeView(),efforts:['anything']},
    makeView([{...connection,endpoint:'file:///fixture'}]),
    makeView([{...connection,endpoint:'https://name:secret@example.invalid/api',hasKey:true}]),
    makeView([{...connection,endpoint:'http://localhost:1/api//'}]),
    makeView([{...connection,models:[{...model,efforts:['invalid']}]}]),
    makeView([{...connection,models:[model,{...model,id:' synthetic '}]}]),
  ];
  for(const value of malformed){
    const ui=mount(()=>value);await settle();
    assert.equal(ui.nodes.add.disabled,true);
    assert.equal(ui.nodes.editor.hidden,true);
    assert.match(ui.nodes.status.textContent,/unknown|failed/i);
  }
});

test('invalid usage metrics are unknown instead of numeric looking results',async()=>{
  const ui=mount(method=>method==='view'?makeView():{providers:makeView(),nativeStatus:'known',native:[{
    id:'fixture-invalid-metrics',label:'Fixture',usageWindows:{fiveHour:{usedPercent:'invalid'},weekly:{usedPercent:-50}},
  }]});
  await settle();await ui.nodes['usage-tab'].onclick();await settle();
  const shown=text(ui.nodes['usage-cards']);
  assert.doesNotMatch(shown,/NaN%|150%/);
  assert.match(shown,/Unknown/);
  assert.doesNotMatch(shown,/Use this account/);
  assert.deepEqual(ui.calls,['view','usage']);
});

test('unknown native usage is not silently interpreted as an empty account list',async()=>{
  const ui=mount(method=>method==='view'?makeView():{providers:makeView(),nativeStatus:'unknown',native:[{id:'stale-fixture',label:'stale-fixture'}]});
  await settle();await ui.nodes['usage-tab'].onclick();await settle();
  assert.match(text(ui.nodes['usage-cards']),/unknown|unconfirmed/i);
  assert.doesNotMatch(text(ui.nodes['usage-cards']),/stale-fixture/);
  assert.deepEqual(ui.calls,['view','usage']);
});

test('saved check status with missing or future time is unknown, never claimed passed',async()=>{
  const values=[
    {...connection,status:'ready',checkedAt:null},
    {...connection,status:'ready',checkedAt:0},
    {...connection,status:'ready',checkedAt:Date.now()+60_000},
    {...connection,status:'offline',checkedAt:null},
  ];
  for(const entry of values){
    const ui=mount(()=>makeView([entry]));await settle();
    assert.match(text(ui.nodes.cards),/Last check unknown/);
    assert.doesNotMatch(text(ui.nodes.cards),/Last check passed|Last check failed/);
    const refresh=all(ui.nodes.cards).find(n=>n.tagName==='BUTTON'&&n.textContent==='Refresh models');
    assert.equal(refresh.disabled,true);
    await refresh.onclick();
    assert.deepEqual(ui.calls,['view']);
  }
});

test('existing edit and replacement-key operations are unavailable rather than acting on cached metadata',async()=>{
  const old={...connection,hasKey:true};
  const ui=mount(method=>{assert.equal(method,'view');return makeView([old]);});
  await settle();
  const edit=all(ui.nodes.cards).find(n=>n.tagName==='BUTTON'&&n.textContent==='Edit');
  assert.equal(edit.disabled,true);
  await edit.onclick();await settle();
  assert.equal(ui.nodes.editor.hidden,true);
  assert.equal(ui.nodes['api-key'].value,'');
  assert.deepEqual(ui.calls,['view']);
});

test('read-only submenu hide and reopen never displays earlier records before refresh',async()=>{
  const extract=(name,async=false)=>accountSrc.match(new RegExp((async?'async ':'')+'function '+name+'\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}'))[0];
  const classes=()=>{const set=new Set;return {add:x=>set.add(x),remove:x=>set.delete(x),contains:x=>set.has(x)}};
  const panel={children:[{value:'stale-fixture'}],classList:classes(),get childElementCount(){return this.children.length},
    replaceChildren(...children){this.children=children}};
  const pending=deferred();
  const context={panel,trigger:{classList:classes(),setAttribute(){}},currentMenu:{},isOpen:true,refreshToken:0,lastSignature:'old',
    cancelHide(){},ensurePanel:()=>panel,el:(tag,cls,text)=>({tag,cls,text}),refreshPanel:()=>pending.promise};
  const handlers=vm.runInNewContext(extract('hidePanel')+'\n'+extract('openPanel',true)+'\n({hidePanel,openPanel})',context);
  handlers.hidePanel();assert.deepEqual(panel.children,[]);
  const opening=handlers.openPanel();
  assert.equal(panel.children.length,1);
  assert.doesNotMatch(JSON.stringify(panel.children),/stale-fixture/);
  pending.resolve();await opening;
});


test('catalog and verification controls stay disabled through load, draft, save and tab changes',async()=>{
  const ui=mount(method=>{
    if(method==='view')return makeView();
    if(method==='save')return makeView([connection]);
    if(method==='usage')return {providers:makeView([connection]),nativeStatus:'unknown',native:[]};
    throw Error('unexpected operation');
  });
  const check=async()=>{
    assert.equal(ui.nodes['refresh-registry'].disabled,true);
    assert.equal(ui.nodes.discover.disabled,true);
    const previous=ui.calls.slice();
    await ui.nodes['refresh-registry'].onclick();await ui.nodes.discover.onclick();
    assert.deepEqual(ui.calls,previous);
  };
  await settle();await check();ui.nodes.add.onclick();await check();
  await submit(ui);await settle();await check();
  await ui.nodes['usage-tab'].onclick();await settle();await check();
  ui.nodes['connections-tab'].onclick();await check();
});

test('a valid historical check is not current availability, and disabled connections show Disabled',async()=>{
  const ui=mount(()=>makeView([
    {...connection,status:'ready',checkedAt:1},
    {...connection,id:'old-offline',status:'offline',checkedAt:1},
    {...connection,id:'disabled',enabled:false,status:'ready',checkedAt:1},
  ]));
  await settle();
  const shown=text(ui.nodes.cards);
  assert.match(shown,/Last check passed/);assert.match(shown,/Last check failed/);assert.match(shown,/Disabled/);
  assert.match(ui.nodes.status.textContent,/saved checks, not current availability/);
  for(const card of ui.nodes.cards.children) for(const b of all(card).filter(n=>n.tagName==='BUTTON')) {
    assert.equal(b.disabled,true);await b.onclick();
  }
  assert.deepEqual(ui.calls,['view']);
});
