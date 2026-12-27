import { parse } from 'acorn';
import { visit } from './lib/ast.mjs';
import { managerSelector } from './lib/manager.mjs';
import { block } from './patches/040-account-menu.mjs';
import { poolRow } from './owl-pool.mjs';
function one(a, label) {
  if (a.length !== 1) throw Error(label + ' expected 1, found ' + a.length);
  return a[0];
}
function once(s, re, label, fn) {
  const m = one([...s.matchAll(re)], label);
  return s.slice(0, m.index) + fn(...m) + s.slice(m.index + m[0].length);
}
export function manager(s) {
  // Owl owns the request transport in app-server-host. UI receives only the
  // public account view. Never return OAuth credentials to the webview.
  s = once(
    s,
    /\.set\([\w.]+,\{prefetchSpaceRoute:\w+,navigate:(\w+),navigateToLocalConversation:(\w+),navigateInNextTask:\w+,pathname:(\w+),search:\w+,rootHref:\w+,prepareNavigation:\w+\}\)/g,
    'navigation',
    (a, nav, local, pathname) =>
      `${a},globalThis.__cxpNavigation={navigate:${nav},navigateToLocalConversation:${local},pathname:${pathname}}`,
  );
  s = once(
    s,
    /enabledReasoningEfforts:(\w+),includeUltraReasoningEffort:\w+,models:(\w+)\}\)\{let (\w+)=\[\],/g,
    'model list',
    (a, effort, models, out) =>
      a.replace(
        'let ' + out + '=[],',
        'const _cxpExternalModels=' + models + '.filter(m=>m.model?.startsWith("cxp/"));let ' + out + '=[],',
      ),
  );
  s = once(
    s,
    /\{models:(\w+),defaultModel:(\w+)\?\?\1\[0\]\?\?null,hasModelSupportingMaxReasoningEffort:/g,
    'model list output',
    (a, out) =>
      a.replace(
        'models:' + out + ',',
        'models:[...' + out + '.filter(m=>!m.model?.startsWith("cxp/")),..._cxpExternalModels],',
      ),
  );
  const desktop = `;(function(){
   const api=globalThis.__codexpp;if(!api?.owl)return;
   globalThis.__cxpActivate=id=>api.owl('select',id);
   globalThis.__cxpSignOut=id=>api.owl('remove',id);
   globalThis.__cxpLogOut=original=>()=>{const id=api.accountsSync()?.activeAccountId;return id?globalThis.__cxpSignOut(id):original?.()};
   globalThis.__cxpPublishThread=id=>{const next=typeof id==="string"&&/^[a-f0-9-]{36}$/i.test(id)?id:null;if(next!==globalThis.__cxpActiveThreadId){globalThis.__cxpActiveThreadId=next;queueMicrotask(()=>globalThis.dispatchEvent(new Event("cxp-current-thread")))}};
   globalThis.__cxpPinThread=async(thread,id)=>{
     const view=api.accountsSync();
     if(!thread||!view.accounts.some(a=>a.id===id))return null;
     await api.learnThreadOwner(thread,id);
     return view;
   };
   globalThis.__cxpProviderCall=async(method,...args)=>{
     const reply=await globalThis.__cxpProviders.call(method,...args);
     if(!reply?.ok)throw Error('Provider request failed');
     return reply.data;
   };
   globalThis.__cxpProviders.onNativeSelect(async({requestId,id})=>{
     let ok=false;
     try {ok=!!(await globalThis.__cxpActivate(id))}finally{await globalThis.__cxpProviderCall('native-selected',requestId,ok)}
   });
   globalThis.__cxpProviders.onChange(()=>globalThis.dispatchEvent(new Event('cxp-providers-changed')));
 })();`;
  return desktop + '\n' + s;
}

export function profile(s) {
  const tree = parse(s, { ecmaVersion: 'latest', sourceType: 'module' });
  const candidates = [],
    actions = [];
  visit(tree, (n, a) => {
    if (n.type === 'Property' && n.key?.name === 'onLogOut' && n.value.type === 'ArrowFunctionExpression')
      actions.push(n.value);
    if (n.type !== 'ObjectPattern') return;
    const props = Object.fromEntries(n.properties.map((p) => [p.key?.name, p.value?.name]));
    if (props.accountIcon && props.logoutItem && props.usageItems && props.accountSwitcher)
      candidates.push({
        fn: a.findLast((x) => x.type === 'FunctionDeclaration'),
        module: a.findLast((x) => x.type === 'FunctionExpression'),
        props,
      });
  });
  const { fn, module, props } = one(candidates, 'profile dropdown');
  const source = s.slice(fn.start, fn.end);
  const [, jsx, children] = one(
    [
      ...source.matchAll(
        /\(0,(\w+)\.jsxs\)\("div",\{className:"flex w-full min-w-0 flex-col",children:\[([\w$,]+)\]/g,
      ),
    ],
    'menu children',
  );
  const react = one(
    [
      ...new Set(
        [...s.slice(module.start, module.end).matchAll(/\(0,([\w$]+)\.useState\)/g)].map((m) => m[1]),
      ),
    ],
    'profile react',
  );
  const menu = one(
    [...new Set([...source.matchAll(/\(0,\w+\.jsx\)\(([\w.]+)\.Separator,\{\}\)/g)].map((m) => m[1]))],
    'menu separator',
  );
  const [, item] = one(
    [
      ...source.matchAll(
        /\(0,\w+\.jsx\)\(([\w.]+),\{leftIcon:.{1,400}?onClick:\w+,children:\(0,\w+\.jsx\)\(\w+.\w+,\{id:"codex.profileDropdown.personalization"/g,
      ),
    ],
    'profile item',
  );
  one(
    children.split(',').filter((x) => x === props.usageItems),
    'usage slot',
  );
  const next = children
    .split(',')
    .map((el) => (el === props.usageItems ? `(0,${jsx}.jsx)(_cxpAccountBlock,{usage:${el}})` : el))
    .join(',');
  const adapter = `const _cxpMenuAdapter={Separator:${menu}.Separator,ItemIcon:p=>${jsx}.jsx("span",{className:"shrink-0 "+(p.className??""),children:p.children})};
 function _cxpMenuItem({LeftIcon,SubText,...p}){return ${jsx}.jsx(${item},{...p,leftIcon:LeftIcon?${jsx}.jsx(LeftIcon,{className:'icon-sm'}):p.leftIcon,children:SubText?${jsx}.jsxs('div',{children:[p.children,${jsx}.jsx('div',{className:'text-xs text-secondary',children:SubText})]}):p.children})}
 `;
  const logout = one(actions, 'logout');
  const pos = fn.start + source.indexOf(children);
  const edits = [
    [
      fn.start,
      fn.start,
      adapter + block({ jsx, menu: '_cxpMenuAdapter', item: '_cxpMenuItem', react, poolRow }) + '\n',
    ],
    [pos, pos + children.length, next],
    [logout.start, logout.end, 'globalThis.__cxpLogOut(' + s.slice(logout.start, logout.end) + ')'],
  ];
  for (const [a, b, replacement] of edits.sort((a, b) => b[0] - a[0]))
    s = s.slice(0, a) + replacement + s.slice(b);
  return s;
}
export function renderer({ locate, patch, toolbars, headerPicker = true }) {
  patch(locate('accountIcon:'), profile);
  patch(locate('VisualizationThreadFrames,{propagateLoadError:'), activeThread);
  if (headerPicker) {
    const shared = headerPicker === 'shared';
    const count = shared ? 1 : 22;
    if (toolbars.length !== count) throw Error('Expected ' + count + ' toolbar chunks');
    for (const rel of toolbars) patch(rel, s => toolbar(s, shared));
  }
  patch(locate('settings.nav.clearHostFilter'), settings);
  patch(locate(managerSelector), (s) => providerDialog() + manager(s));
}

import fs from 'node:fs';
import { helpers as headerHelpers } from './patches/095-thread-account-header.mjs';

function providerDialog() {
  const asset = (f) => fs.readFileSync(new URL('../hub/' + f, import.meta.url), 'utf8');
  const body = asset('providers.html').match(/<body>([\s\S]*?)<script/)[1];
  const style = asset('providers.css').replace(':root', ':host');
  return `;globalThis.__cxpProviderDialog=()=>{
   const doc=globalThis.document;
   const existing=doc.querySelector("dialog[data-cxp=providers]");
   if(existing){existing.focus();return}
   const dialog=doc.createElement("dialog");dialog.dataset.cxp="providers";
   dialog.setAttribute('aria-label','Codex++ Providers');
   dialog.style.cssText="margin:auto;position:fixed;inset:0;width:min(950px,90vw);height:min(720px,88vh);border:1px solid #444;border-radius:16px;background:#171819;color:white;padding:0;box-shadow:0 12px 70px #0006;overscroll-behavior:contain";
   dialog.addEventListener('close',()=>dialog.remove(),{once:true});
   const container=doc.createElement('div');dialog.append(container);
   const root=container.attachShadow({mode:'open'});
   root.innerHTML=${JSON.stringify('<style>' + style + ' header{padding-right:60px} #finish{position:absolute;right:13px;top:21px;border-radius:50%;font-size:20px;height:32px;width:32px;padding:0;}</style><button id="finish" aria-label="Close">×</button>' + body)};
   root.getElementById('finish').onclick=()=>dialog.close();
   doc.body.append(dialog);dialog.showModal();
   const document={getElementById:id=>root.getElementById(id),querySelectorAll:s=>root.querySelectorAll(s),createElement:tag=>doc.createElement(tag)};
   const window={providers:globalThis.__cxpProviders};
   ${asset('providers-ui.js')}
 };\n`;
}
export function settings(s) {
  return once(
    s,
    /return\(0,(\w+)\.jsx\)\([\w.]+,\{content:\w+\?\w+:\w+,side:"right",sideOffset:\d+,disabled:[^;]{1,90}?,children:\(0,\1.jsx\)\(([\w.]+),\{ref:.{1,480}?"data-settings-panel-slug":.{1,190}?hideLabel:([^,]+),.{1,330}?\}\)\},(\w+)\.slug\)/g,
    'settings row',
    (m, j, item, collapse, section) => {
      const icon = `p=>${j}.jsx('svg',{...p,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.6,children:${j}.jsx('path',{d:'M9 3v4m6-4v4M6 7h12v2a6 6 0 0 1-6 6v6m-6-12a6 6 0 0 0 6 6'})})`;
      return `return ${j}.jsxs(${j}.Fragment,{children:[${m.slice(6)},${section}.slug==="usage"?${j}.jsx(${item},{icon:${icon},label:"Providers",hideLabel:${collapse},isActive:false,onClick:()=>globalThis.__cxpProviderDialog(),"aria-label":"Providers","data-cxp":"cxp-provider-settings-entry"}):null]},${section}.slug)`;
    },
  );
}
// The router module supplies a single React context even if another chunk
// wins the race to load the shared toolbar. Update it only after render.
export function activeThread(s) {
  const at = s.indexOf('VisualizationThreadFrames,{propagateLoadError:');
  const start = s.indexOf('function ', at);
  const scope = s.slice(start, s.indexOf('}var ', start) + 1);
  const [, react] = one([...scope.matchAll(/\(0,(\w+)\.useEffect\)/g)], 'layout React');
  const [, jsx] = one([...scope.matchAll(/\(0,(\w+)\.jsx\)\(\w+,\{activeThreadId:/g)], 'layout jsx');
  const helpers = headerHelpers({ jsx, react, owl: true });
  const code = `
  function _cxpSubscribe(callback){
    globalThis.addEventListener("cxp-current-thread",callback);
    return ()=>globalThis.removeEventListener("cxp-current-thread",callback);
  }
  function _cxpCurrentThread(){return globalThis.__cxpActiveThreadId??null}
  function _cxpCurrentAccount(){
    const id=${react}.useSyncExternalStore(_cxpSubscribe,_cxpCurrentThread);
    return !id||!globalThis.__codexpp?null:${jsx}.jsx(globalThis.__cxpThreadAccountPicker,{conversationId:id,hostId:"local"},id);
  }
  `;
  const legacy = /\{activeThreadId:(\w+)\}=\w+,\w+=\(0,[\w.]+\)\([\w.]+\),\w+=\(0,[\w.]+\)\([\w.]+\);/g;
  const current = /\{activeThreadId:(\w+)\}=\w+,[^{}]*;/g;
  const pattern = [...scope.matchAll(legacy)].length === 1 ? legacy : current;
  const updated = once(scope, pattern, 'active thread', (a, t) => a + `globalThis.__cxpPublishThread?.(${t});`);
  return (
    s.slice(0, start) +
    helpers +
    '\n' +
    code +
    'globalThis.__cxpCurrentAccount=_cxpCurrentAccount;\n' +
    updated +
    s.slice(start + scope.length)
  );
}
export function toolbar(s, shared = false) {
  const at = s.indexOf('"ms-auto flex items-center justify-end"');
  if (at < 0 || (!shared && !s.slice(at - 810, at).includes('"data-app-shell-header-toolbar"')))
    throw Error('Missing shell toolbar');
  const start = s.lastIndexOf(shared ? 'function(' : 'function ', at);
  const scope = s.slice(start, shared ? at + 480 : s.indexOf('}function ', at) + 1);
  if (shared && (s.lastIndexOf('"ms-auto flex items-center justify-end"') !== at ||
      !/\{children:\w+,compact:\w+,allowShrink:\w+,secondary:\w+\}/.test(scope) ||
      !scope.includes('"hidden @2xl/app-shell-header-toolbar:contents"')))
    throw Error('Unexpected shared toolbar actions');
  const [children, jsx] = one(
    [...scope.matchAll(/\(0,(\w+)\.jsxs\)\("div",\{className:\w+,children:\[\w+,\w+\]\}\)/g)],
    'trailing actions',
  );
  const replacement = children.replace(
    'children:[',
    'children:[globalThis.__cxpCurrentAccount?' + jsx + '.jsx(globalThis.__cxpCurrentAccount,{}):null,',
  );
  return s.slice(0, start) + scope.replace(children, replacement) + s.slice(start + scope.length);
}
