import { afterManagerInitialized, managerSelector } from './lib/manager.mjs';
function replace(s, pattern, repl) {
  if ([...s.matchAll(pattern)].length !== 1) throw Error('Host contract changed: ' + pattern);
  return s.replace(pattern, repl);
}
export function hosted({ patch, find }) {
  const hub = 'require(require("node:path").resolve(__dirname,"../../../hub/owl.cjs"))';
  patch(find('.vite/build', 'App server utility started'), (s) =>
    replace(
      s,
      /let (\w+)=\(0,[\w.$]+\)\("app-server-host"\),\w+=\(0,[\w.$]+\)\("app-server-host"\);/g,
      (a, child) => a + hub + '.attach(' + child + ');',
    ),
  );
  patch('.vite/build/app-server-host.js', (s) => {
    s = replace(
      s,
      /process\.parentPort\.on\("message",(\w+)=>\{let (\w+)=\w+\.parse\(\1\.data\)/g,
      (a, event) =>
        a.replace(
          '{let ',
          `{if(${event}.data?.type==="codexpp:attach"){globalThis.__cxpOwl.attachPort(${event}.ports[0]);return}let `,
        ),
    );
    s = replace(
      s,
      /this.connection=new \w+\(\w+,\{\.\.\.\w+,getSkysightRecorderController:[^}]+,transport:\w+\}\),/g,
      (a) => a + 'globalThis.__cxpOwl.connect(this.connection),',
    );
    return 'globalThis.__cxpOwl=' + hub + '.utility();\n' + s;
  });
  patch(find('.vite/build', managerSelector), (s) => {
    const anchor =
      /case"currentTime\/read":(\w+)\((\w+),\{id:(\(0,\w+\.\w+\))\((\w+)\),result:\{currentTimeAt:Math.floor\(Date.now\(\)\/1e3\)\}\},(\w+).threadId\);break;case"account\/chatgptAuthTokens\/refresh":case"attestation\/generate":break;/g;
    s = replace(s, anchor, (a, reply, method, map, id, args) =>
      a.replace(
        'case"attestation/generate":break;',
        `{
     const rid=${map}(${id});
     globalThis.__cxpOwl.refresh(${args}).catch(()=>null).then(value=>${reply}(${method},value?{id:rid,result:value}:{id:rid,error:{code:-32603,message:"Sign in again in Codex++"}},${args}.threadId));
     break}case"attestation/generate":break;`,
      ),
    );
    return afterManagerInitialized(s, 'globalThis.__cxpOwl.install(this)');
  });
}
