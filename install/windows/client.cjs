'use strict';
// A separate companion, not an installer or a patcher. Use the already
// registered Store app; its current layout, executable and data path are private.
const {execFileSync, spawn} = require('node:child_process');
const path = require('node:path');
const FAMILY = 'OpenAI.Codex_2p2nqsd0c76g0';
const appId = value => typeof value === 'string' && value.length <= 64 && /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/.test(value);
const same = (left, right) => typeof left === 'string' && left.toLowerCase() === right.toLowerCase();
const fail = (code, message, extra = {}) => ({ok:false, code, message, ...extra});
const HELP = 'Usage: node install/windows/client.cjs [check|open] [--app-id <registered-id>]\n' +
  'check (the default) reads Store metadata; open requests a normal launch of the unmodified app.';

function version(s) {
  if (typeof s !== 'string' || !/^\d{1,5}(\.\d{1,5}){3}$/.test(s)) return null;
  const n = s.split('.').map(Number);
  return n.every(x => x <= 65535) ? n : null;
}
function compare(a, b) {
  for (let i=0; i<4; i++) if (a[i] !== b[i]) return a[i]-b[i];
  return 0;
}
function selectClient(snapshot, requestedId) {
  const host = version(snapshot?.hostVersion);
  if (!host || host[0] !== 10 || host[1] !== 0 || !same(snapshot?.installationType, 'Client'))
    return fail('unsupported-os', 'This companion is for Windows 10 and 11 desktop editions.');
  if (!Array.isArray(snapshot.packages) || !Array.isArray(snapshot.startApps))
    return fail('inventory-invalid', 'Windows returned incomplete Store or Start menu metadata.');
  const rows = snapshot.packages.filter(p => same(p?.family, FAMILY));
  if (!rows.length) return fail('package-missing', 'Install or update the new ChatGPT desktop app for this Windows user. ChatGPT Classic alone is not the Codex client.');
  if (rows.some(p => !version(p.version))) return fail('package-version-invalid', 'Windows returned an invalid Store package version.');
  rows.sort((a,b) => -compare(version(a.version),version(b.version)));
  const p = rows[0];
  if (rows[1] && compare(version(rows[1].version),version(p.version)) === 0)
    return fail('ambiguous-package', 'Multiple current registrations have the same version. Repair the Store registration.');
  if (p.development !== false || !same(p.signatureKind,'Store') || !same(p.status,'Ok'))
    return fail('package-not-ready', 'The current registration is not a healthy Microsoft Store package. Check for an update or contact your administrator.');
  if (!Array.isArray(p.targets) || !Array.isArray(p.apps))
    return fail('manifest-invalid', 'The registered application manifest is incomplete.');
  // A specific device family overrides Windows.Universal. MaxVersionTested is
  // a behavior opt-in, not a maximum supported OS version.
  let targets = p.targets.filter(t => same(t?.name, 'Windows.Desktop'));
  if (!targets.length) targets = p.targets.filter(t => same(t?.name,'Windows.Universal'));
  const minimum = targets.length === 1 && version(targets[0].min);
  if (!minimum) return fail('unsupported-manifest','No unambiguous desktop minimum OS version was found in the installed manifest.');
  const details = {windows:host[2] >= 22000 ? '11':'10', hostVersion:snapshot.hostVersion, packageVersion:p.version, minVersion:targets[0].min};
  if (compare(host,minimum) < 0) return fail('os-too-old','This Store version requires a newer Windows build.',details);
  // Only accept an ID that both the current manifest and Start independently
  // register. Display names can be localized, renamed, or shared with Classic.
  const visible = new Set(snapshot.startApps.filter(x => typeof x === 'string').map(x => x.toLowerCase()));
  const apps = new Map();
  for (const id of p.apps) if (appId(id) && visible.has((FAMILY+'!'+id).toLowerCase())) apps.set(id.toLowerCase(),id);
  if (!apps.size) return fail('no-start-entry','The installed app has no matching user-visible Start entry.',details);
  if (requestedId !== undefined && (!appId(requestedId) || !apps.has(requestedId.toLowerCase())))
    return fail('unknown-app-id','The requested ID is not a registered Start entry.',details);
  if (requestedId === undefined && apps.size !== 1)
    return fail('ambiguous-app-id','Choose one registered application with --app-id.',{...details, choices:[...apps.values()].sort()});
  const id = requestedId === undefined ? apps.values().next().value : apps.get(requestedId.toLowerCase());
  return {ok:true, code:'ready', ...details, aumid:FAMILY+'!'+id};
}
function nativeServices({env=process.env, arch=process.arch, dir=__dirname, read=execFileSync, start=spawn} = {}) {
  const root = env.SystemRoot;
  if (!root || !/^[A-Za-z]:[\\/]/.test(root)) throw new Error('system directory unavailable');
  const sys = arch === 'ia32' && env.PROCESSOR_ARCHITEW6432 ? 'Sysnative' : 'System32';
  const ps = path.win32.join(root, sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    inventory: () => JSON.parse(read(ps, ['-NoLogo','-NoProfile','-NonInteractive','-File',path.win32.join(dir,'read-client.ps1')], {
      encoding:'utf8', shell:false, windowsHide:true, timeout:30000, stdio:['ignore','pipe','pipe']
    }).replace(/^\uFEFF/,'')),
    open: aumid => new Promise((resolve,reject) => {
      const child = start(path.win32.join(root,'explorer.exe'), ['shell:AppsFolder\\'+aumid], {
        shell:false, stdio:'ignore', detached:true
      });
      child.once('error',reject);
      child.once('spawn',() => { child.unref(); resolve(); });
    })
  };
}
async function run(args, {platform=process.platform, services=nativeServices} = {}) {
  if (args.length === 1 && ['--help','-h'].includes(args[0])) return {ok:true,code:'help',message:HELP};
  const action = args[0] ?? 'check';
  if (!['check','open'].includes(action) || !([0,1].includes(args.length) ||
      (args.length === 3 && args[1] === '--app-id' && appId(args[2]))))
    return fail('usage',HELP);
  if (platform !== 'win32') return fail('not-windows','Run this companion on the Windows desktop that has the Store client installed.');
  let api, result;
  try {
    api = services();
    result = selectClient(await api.inventory(), args[2]);
  } catch {
    return fail('inventory-unavailable','Windows inventory could not be read. Use Windows PowerShell 5.1 with the Appx and StartLayout modules and verify that your organization permits local scripts.');
  }
  if (!result.ok || action === 'check') return result;
  try {
    await api.open(result.aumid);
    return {...result, code:'activation-requested',message:'Asked Windows to open the registered app; this does not verify a visible window.'};
  } catch {
    return fail('activation-failed','Windows Explorer could not be started for package activation.');
  }
}
module.exports = {run,selectClient,nativeServices};
if (require.main === module) run(process.argv.slice(2)).then(r => {
  console.log(JSON.stringify(r,null,2));
  process.exitCode = r.ok ? 0 : (r.code === 'usage' ? 2 : 1);
});
