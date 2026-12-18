'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const base = path.join(__dirname,'..','install','windows');
const {run,selectClient,nativeServices} = require('../install/windows/client.cjs');

const family = 'OpenAI.Codex_2p2nqsd0c76g0';
const aumid = family+'!App';
function fixture(hostVersion='10.0.19045.6000') {
  return {hostVersion,installationType:'Client',packages:[{
    family,version:'26.1201.5000.0',development:false,status:'Ok',signatureKind:'Store',
    apps:['App','HiddenHelper'],
    targets:[{name:'Windows.Desktop',min:'10.0.19041.0',maxVersionTested:'10.0.19044.0'}]
  }],startApps:[aumid,'Other.Codex_other!App']};
}
const mutate = edit => {const s=fixture(); edit(s,s.packages[0]); return s;};
const success = result => {assert.equal(result.ok,true,JSON.stringify(result)); return result;};
const failed = (result, code) => {assert.equal(result.ok,false); assert.equal(result.code,code);};

for (const [v,os] of [['10.0.19045.6000','10'],['10.0.22631.3000','11'],['10.0.26100.9999','11']]) {
  test('registered client on '+v, () => {
    const r=success(selectClient(fixture(v))); assert.equal(r.windows,os); assert.equal(r.aumid,aumid);
  });
}
test('uses numeric newest version; does not rely on an EXE path or name', () => {
  const s=mutate((s,p)=>{p.version='26.99.0.0'; s.packages.push({...p, version:'26.100.0.0',apps:['NewApp']}); s.startApps.push(family+'!NewApp');});
  assert.equal(success(selectClient(s)).aumid,family+'!NewApp');
});
test('refuses equal latest registrations',()=>failed(selectClient(mutate((s,p)=>{s.packages.push({...p});})),'ambiguous-package'));
test('does not silently fall back to an old package while an update is unhealthy',()=>failed(selectClient(mutate((s,p)=>{s.packages.push({...p,version:'28.1.0.0',status:'Modified'});})),'package-not-ready'));
test('uses manifest minimum including OS revision, ignoring MaxVersionTested as upper bound',()=>{
  const s=mutate((s,p)=>{p.targets[0].min='10.0.19045.6001';});
  failed(selectClient(s),'os-too-old'); s.hostVersion='10.0.19045.6001';success(selectClient(s));
});
test('Desktop overrides Universal, Universal alone is valid',()=>{
  const s=mutate((s,p)=>{p.targets.unshift({name:'Windows.Universal',min:'10.0.1.0'});p.targets[1].min='10.0.22000.0';});
  failed(selectClient(s),'os-too-old');s.packages[0].targets.pop();success(selectClient(s));
});
for (const [label,edit,code] of [
  ['server',s=>{s.installationType='Server';},'unsupported-os'],
  ['old OS',s=>{s.hostVersion='6.3.9600.0';},'unsupported-os'],
  ['invalid inventory',s=>{s.startApps=null;},'inventory-invalid'],
  ['Classic or unrelated package',(_,p)=>{p.family='OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0';},'package-missing'],
  ['different publisher',(_,p)=>{p.family='OpenAI.Codex_anotherpublisher';},'package-missing'],
  ['unregistered',s=>{s.packages=[];},'package-missing'],
  ['developer package',(_,p)=>{p.development=true;},'package-not-ready'],
  ['not Store-signed',(_,p)=>{p.signatureKind='Developer';},'package-not-ready'],
  ['unhealthy',(_,p)=>{p.status='Tampered';},'package-not-ready'],
  ['malformed package version',(_,p)=>{p.version='1.0.66000.0';},'package-version-invalid'],
  ['missing targets',(_,p)=>{p.targets=null;},'manifest-invalid'],
  ['non-desktop target',(_,p)=>{p.targets=[{name:'Windows.Mobile',min:'10.0.1.0'}];},'unsupported-manifest'],
  ['incomplete minimum',(_,p)=>{p.targets[0].min='10.0';},'unsupported-manifest'],
  ['ambiguous desktop minimum',(_,p)=>{p.targets.push({...p.targets[0]});},'unsupported-manifest'],
  ['missing Start entry',s=>{s.startApps=[];},'no-start-entry'],
  ['Start entry missing from manifest',s=>{s.startApps=[family+'!OldApp'];},'no-start-entry']
]) test(label,()=>failed(selectClient(mutate(edit)),code));
test('multiple visible apps require exact explicit selection',()=>{
  const s=mutate(s=>s.startApps.push(family+'!HiddenHelper'));
  const r=selectClient(s);failed(r,'ambiguous-app-id');assert.deepEqual(r.choices,['App','HiddenHelper']);
  assert.equal(success(selectClient(s,'hIDdenHelper')).aumid, family+'!HiddenHelper');
  failed(selectClient(s,'Other'),'unknown-app-id');
});
test('does not select an unadvertised helper or an arbitrary launch argument',()=>{
  failed(selectClient(fixture(),'HiddenHelper'),'unknown-app-id');
  failed(selectClient(fixture(),'not an id'),'unknown-app-id');
});
const harness = (snapshot=fixture()) => {
  const calls=[];return {calls,opts:{platform:'win32',services:()=>({
    inventory(){calls.push('inventory');return snapshot;},
    open(id){calls.push(id);}
  })}};
};
test('check is read only, including when no action was given',async()=>{
  for (const args of [[],['check']]) {
    const {opts,calls}=harness();success(await run(args,opts));assert.deepEqual(calls,['inventory']);
  }
});
test('explicit open requests exactly one activation using only the verified AUMID',async()=>{
  const {opts,calls}=harness();assert.equal(success(await run(['open'],opts)).code,'activation-requested');
  assert.deepEqual(calls,['inventory',aumid]);
});
test('open cannot reach activation without a matching app',async()=>{
  const {opts,calls}=harness(mutate(s=>{s.packages=[];}));
  failed(await run(['open'],opts),'package-missing');assert.deepEqual(calls,['inventory']);
});
test('bad flags, free-form target paths, and shell text never reach the native adapter',async()=>{
  for(const a of [['--open'],['open','C:\\Apps\\app.exe'],['other'],['open','--app-id','a/b']]) {
    const {opts,calls}=harness();failed(await run(a,opts),'usage');assert.deepEqual(calls,[]);
  }
});
test('does not read Windows metadata or launch anything on other hosts',async()=>{
  const {opts,calls}=harness();failed(await run(['open'],{...opts,platform:'darwin'}),'not-windows');
  assert.deepEqual(calls,[]);
});
test('Windows inventory and activation failures are distinguished',async()=>{
  const opts={platform:'win32',services:()=>({inventory(){throw Error('fixture');}})};
  failed(await run(['check'],opts),'inventory-unavailable');
  opts.services=()=>({inventory:fixture,open(){throw Error('fixture');}});
  failed(await run(['open'],opts),'activation-failed');
});
test('the actual CLI prints help and rejects invalid commands without crossing OS boundaries',()=>{
  for(const [args,code,exit] of [[['--help'],'help',0],[['oops'],'usage',2]]) {
    const r=spawnSync(process.execPath,[path.join(base,'client.cjs'),...args],{encoding:'utf8'});
    assert.equal(r.status,exit);assert.equal(JSON.parse(r.stdout).code,code);
  }
  if(process.platform!=='win32'){
    const r=spawnSync(process.execPath,[path.join(base,'client.cjs'),'check'],{encoding:'utf8'});
    assert.equal(r.status,1);assert.equal(JSON.parse(r.stdout).code,'not-windows');
  }
});
test('legacy installer has an early exit for check/open, before any installer setup',()=>{
  const installer=fs.readFileSync(path.join(base,'install.ps1'),'utf8');
  const at=installer.indexOf("Join-Path $PSScriptRoot 'client.ps1'");
  assert.ok(at>0 && at<installer.indexOf('$RepoRoot ='));
  assert.match(installer.slice(at,installer.indexOf('$RepoRoot =')), /exit \$LASTEXITCODE/);
});

test('native adapter uses bounded argument vectors, including Unicode/space/bracket paths and WOW64',async()=>{
  for (const [arch,system] of [['arm64','System32'],['x64','System32'],['ia32','Sysnative']]) {
    const calls=[]; const ctr = nativeServices({
      env:{SystemRoot:'C:\\Windows',PROCESSOR_ARCHITEW6432:'AMD64'}, arch, dir:'D:\\Тест [Lab]\\Codex tools',
      read(exe,args,opts) {calls.push({exe,args,opts}); return '\ufeff'+JSON.stringify(fixture());},
      start(exe,args,opts) {
        const child=new (require('node:events').EventEmitter)();child.unref=()=>{};
        calls.push({exe,args,opts});process.nextTick(()=>child.emit('spawn'));return child;
      }
    });
    const check = await run(['check'],{platform:'win32',services:()=>ctr});success(check);
    assert.equal(calls.length,1);const q=calls[0];
    assert.equal(q.exe,'C:\\Windows\\'+system+'\\WindowsPowerShell\\v1.0\\powershell.exe');assert.equal(q.opts.shell,false);
    assert.deepEqual(q.args,['-NoLogo','-NoProfile','-NonInteractive','-File','D:\\Тест [Lab]\\Codex tools\\read-client.ps1']);
    await ctr.open(check.aumid);assert.deepEqual(calls[1].args,['shell:AppsFolder\\'+aumid]);
    assert.equal(calls[1].exe,'C:\\Windows\\explorer.exe');assert.equal(calls[1].opts.shell,false);
  }
});
test('PowerShell parser and real inventory serializer with synthetic registry, Appx and Start cmdlets', t=>{
  const shell=process.platform==='win32'?'powershell.exe':'pwsh';
  const r=spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-File',path.join(__dirname,'stock-windows-client-fixture.ps1')],{encoding:'utf8',timeout:30000});
  if(process.platform!=='win32' && r.error?.code==='ENOENT') return t.skip('PowerShell not installed on this host.');
  assert.equal(r.error,undefined);
  assert.equal(r.status,0,r.stderr);
  const data=JSON.parse(r.stdout.replace(/^\uFEFF/,''));
  assert.equal(data.packages.length,1);assert.deepEqual(data.startApps,[aumid]);
  const result=success(selectClient(data));assert.equal(result.aumid,aumid);assert.equal(result.minVersion,'10.0.19041.0');
});
