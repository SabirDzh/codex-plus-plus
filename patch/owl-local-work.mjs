import { parse } from 'acorn';
import { visit } from './lib/ast.mjs';

export const executorSelector = 'Local Work executor startup failed';
export const workMarker = '/*codexpp-local-work-v1*/';

function only(nodes, label) {
  if (nodes.length !== 1) throw Error('Local Work ' + label + ': expected one match, got ' + nodes.length);
  return nodes[0];
}

// Change only the Mac installation store and the CLI login at the existing
// spawn site. Keep upstream permission, account, sandbox, stop and retry paths.
export function patchLocalWork(source) {
  if (source.includes(workMarker)) return source;
  const classes = [];
  visit(parse(source, { ecmaVersion: 'latest' }), (n, parents) => {
    if (n.type === 'Literal' && n.value === executorSelector)
      classes.push(parents.findLast(p => p.type === 'ClassBody'));
  });
  const body = only(classes, 'executor class');
  const method = name => only(body.body.filter(n => n.type === 'MethodDefinition' && n.key.name === name), name);
  const stores = [], registrations = [], spawns = [], names = [];
  visit(method('postExecutorRegistration'), n => {
    if (n.type !== 'ObjectExpression' || !n.properties.some(p => p.key?.name === 'installation_id')) return;
    for (const p of n.properties) if (p.key?.name === 'displayName') names.push(p.value);
  });
  visit(method('constructor'), n => {
    if (n.type === 'AssignmentExpression' && n.left.object?.type === 'ThisExpression' &&
        n.left.property.name === 'installation' && n.right.type === 'NewExpression' &&
        n.right.arguments.length === 1 && n.right.arguments[0].type === 'Identifier') stores.push(n.right);
  });
  const start = method('startOnce');
  visit(start, (n, parents) => {
    if (n.type !== 'CallExpression') return;
    if (n.callee.object?.type === 'ThisExpression' && n.callee.property.name === 'registerExecutor' &&
        parents.at(-1)?.type === 'AwaitExpression') {
      registrations.push(parents.findLast(p => p.type === 'VariableDeclaration'));
    }
    const config = n.arguments[0];
    if (config?.type !== 'ObjectExpression' || n.arguments.length !== 1) return;
    const args = config.properties.find(p => p.key?.name === 'args')?.value;
    if (args?.type === 'ArrayExpression' && args.elements.some(e => e?.value === 'exec-server') &&
        args.elements.some(e => e?.value === '--environment-id') &&
        config.properties.some(p => p.key?.name === 'streamStdin')) spawns.push(n);
  });
  const store = only(stores, 'installation');
  const name = only(names, 'display name');
  const registration = only(registrations, 'registration');
  const spawn = only(spawns, 'spawn');
  if (!registration || !start.value.async || registration.end >= spawn.start ||
      !source.slice(registration.end, spawn.start).includes('.aborted') ||
      source.includes('__cxpSpawnWork')) throw Error('Local Work startup contract changed');
  const text = n => source.slice(n.start, n.end);
  const changes = [
    [store.start, store.end, workMarker +
      'require(require("node:path").join(process.resourcesPath,"hub","local-work.cjs")).createInstallation(' +
      '{resourcesPath:process.resourcesPath,userDataPath:' + text(store.arguments[0]) + '.userDataPath})'],
    [name.start, name.end, 'this.installation.displayName((' + text(name) + '))'],
    [registration.end, registration.end,
      ';const __cxpSpawnWork=await this.installation.prepareExecutor(this);'],
    [spawn.start, spawn.end, '__cxpSpawnWork((' + text(spawn.callee) + '),' + text(spawn.arguments[0]) + ')'],
  ];
  for (const [from, to, replacement] of changes.sort((a, b) => b[0] - a[0]))
    source = source.slice(0, from) + replacement + source.slice(to);
  return source;
}
