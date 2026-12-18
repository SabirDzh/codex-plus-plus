// Safe by construction: the launch operation in successful fixtures is a logger,
// never Launch Services. No profiles, real apps, networking or patcher are used.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const installer = path.resolve(dir, "../install/mac/install.sh");
const helper = path.resolve(dir, "../install/mac/client.sh");
const mac = (name, fn) => test(name, { skip: process.platform !== "darwin" }, fn);
function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "codexpp-client-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
function makeApp(d, name="Chat GPT (Test).app", changes={}) {
  const app = path.join(d, name);
  fs.mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
  const plist = path.join(app, "Contents/Info.plist");
  const values = {
    CFBundlePackageType:"APPL", CFBundleIdentifier:"com.openai.codex",
    CFBundleShortVersionString:"27.2.1300", CFBundleVersion:"90000",
    CFBundleExecutable:"Official Test", LSMinimumSystemVersion:"13.4.0", ...changes,
  };
  // plutil reads JSON as a property list. The executable is an inert placeholder.
  fs.writeFileSync(plist, JSON.stringify(values));
  fs.writeFileSync(path.join(app, "Contents/MacOS/Official Test"), "", { mode:0o700 });
  return app;
}
const driver = `
set -eu
source "$1"; shift
client_verify() { test "$FIX_SIGNATURE_OK" = yes; }
client_native_arch() { printf '%s\\n' "$FIX_ARCH"; }
client_has_arch() { test "$2" = "$FIX_BINARY_ARCH"; }
client_os_version() { printf '%s\\n' "$FIX_OS"; }
client_open() { printf '%s\\0' "$@" >> "$FIX_LOG"; test "$FIX_OPEN_OK" = yes; }
client_main "$@"
`;
function run(d, args, vars={}) {
  const log = path.join(d, "launch.bin");
  fs.rmSync(log, { force:true });
  const res = spawnSync("/bin/bash", ["-c", driver, "client-fixture", helper, ...args], {
    encoding:"utf8", env:{ PATH:"/usr/bin:/bin", HOME:d, FIX_LOG:log, FIX_SIGNATURE_OK:"yes",
      FIX_ARCH:"arm64", FIX_BINARY_ARCH:"arm64", FIX_OS:"15.10", FIX_OPEN_OK:"yes", ...vars },
  });
  assert.ifError(res.error);
  return {...res, calls:fs.existsSync(log) ? fs.readFileSync(log,"utf8").split("\0").slice(0,-1) : []};
}
function rejected(runResult, cause) {
  assert.notEqual(runResult.status,0);
  assert.match(runResult.stderr,cause);
  assert.deepEqual(runResult.calls,[]);
}
mac("a future native client does not need any ASAR layout, Node, or build tools", t=>{
  const d=tmp(t), app=makeApp(d);
  const r=run(d,["check-client",app]);
  assert.equal(r.status,0,r.stderr); assert.match(r.stdout,/27\.2\.1300 \(build 90000\)/);
  assert.match(r.stdout,/not verified or installed/); assert.deepEqual(r.calls,[]);
});
mac("official ChatGPT bundle ID and the selected canonical path with spaces", t=>{
  const d=tmp(t), app=makeApp(d,"Odd $ & ! name.app",{CFBundleIdentifier:"com.openai.chat"});
  const link=path.join(d,"Alias.app"); fs.symlinkSync(app,link);
  const r=run(d,["open-client",link]);
  assert.equal(r.status,0,r.stderr); assert.deepEqual(r.calls,[fs.realpathSync(app)]);
  assert.match(r.stdout,/Launch Services accepted/);
});
mac("reports launch refusal rather than claiming success", t=>{
  const d=tmp(t), app=makeApp(d); const r=run(d,["open-client",app],{FIX_OPEN_OK:"no"});
  assert.notEqual(r.status,0); assert.match(r.stderr,/did not accept/); assert.doesNotMatch(r.stdout,/accepted/);
});
mac("auto-discovery deduplicates symlinks but refuses competing installations", t=>{
  const d=tmp(t), app=makeApp(d); const alias=path.join(d,"Alias.app"); fs.symlinkSync(app,alias);
  function select(paths) {
    return spawnSync("/bin/bash",["-c",'source "$1"; shift; client_select "$@"',"client-fixture",helper,...paths],{encoding:"utf8"});
  }
  assert.equal(select([app,alias]).stdout.trim(),fs.realpathSync(app));
  const other=makeApp(d,"Other.app"); const res=select([app,other]);
  assert.notEqual(res.status,0); assert.match(res.stderr,/multiple desktop apps found/);
});
mac("missing bundle and extra launch arguments fail without a launch", t=>{
  const d=tmp(t); rejected(run(d,["open-client",path.join(d,"Missing.app")]),/not found/);
  rejected(run(d,["open-client",makeApp(d),"surplus"]),/usage/);
});
for (const [label,patch,vars,cause] of [
  ["a renamed local copy", {CFBundleIdentifier:"com.local.codexpp"},{},/not the official/],
  ["an unverified signature", {},{FIX_SIGNATURE_OK:"no"},/could not verify/],
  ["a non-application package", {CFBundlePackageType:"BNDL"},{},/not an application/],
  ["an unspecified build", {CFBundleVersion:""},{},/missing app build/],
  ["an invalid executable name", {CFBundleExecutable:"../OtherApp"},{},/missing bundle executable/],
  ["an unavailable native CPU slice", {},{FIX_BINARY_ARCH:"x86_64"},/no native arm64 slice/],
  ["an unknown host architecture", {},{FIX_ARCH:"other"},/unrecognized Mac CPU/],
  ["a macOS version below the global minimum", {LSMinimumSystemVersion:"15.11"},{},/requires macOS 15\.11/],
  ["a macOS version below its architecture-specific minimum",
    {LSMinimumSystemVersionByArchitecture:{arm64:"16.1",x86_64:"13.0"}},{},/requires macOS 16\.1/],
  ["an invalid minimum version", {LSMinimumSystemVersion:"abc"},{},/invalid minimum/],
]) mac("does not launch: "+label, t=>{
  const d=tmp(t), app=makeApp(d,"Official.app",patch);
  rejected(run(d,["open-client",app],vars),cause);
});
mac("the public installer check refuses an unsigned fixture even with the expected ID", t=>{
  const d=tmp(t), app=makeApp(d);
  const r=spawnSync("/bin/bash",[installer,"check-client",app],{encoding:"utf8",env:{PATH:"/usr/bin:/bin",HOME:d}});
  assert.ifError(r.error); assert.notEqual(r.status,0); assert.match(r.stderr,/could not verify/);
});
