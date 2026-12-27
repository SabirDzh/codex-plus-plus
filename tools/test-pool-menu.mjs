import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { poolRow } from '../patch/owl-pool.mjs';
import { block } from '../patch/patches/040-account-menu.mjs';
import routing from '../hub/routing.cjs';

function mount(save) {
  const values = [], effects = [], events = [];
  let i;
  const react = {
    useState(initial) {
      const index = i++;
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial;
      return [values[index], value => { values[index] = typeof value === 'function' ? value(values[index]) : value; }];
    },
    useRef(initial) { return this.useState({ current: initial })[0]; },
    useEffect(effect) { effects.push(effect); },
  };
  const make = (type, props) => ({ type, ...props });
  const api = {
    accountsSync: () => ({ accounts: [{ id: 'alpha' }, { id: 'beta' }] }),
    routingView: () => routing.read(), setAutoRoute: save,
    owl: async op => { assert.equal(op, 'pool-status'); return { available: 1, total: 2 }; },
  };
  const context = {
    react, runtime: { jsx: make, jsxs: make }, menu: { Separator: 'hr' }, item: 'div',
    __codexpp: api, Event, dispatchEvent: event => events.push(event.type),
  };
  const source = block({ jsx:'runtime', menu:'menu', item:'item', react:'react', poolRow });
  const render = vm.runInNewContext(source + ';_cxpAccountBlock', context);
  return {
    render() {
      i = 0;
      const row = render({}).children.find(item => item?.type?.name === '_cxpAutoRow');
      return row.type(row);
    },
    effects, events,
  };
}

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cxp-pool-'));
  const prev = process.env.USER_DATA_DIR;
  process.env.USER_DATA_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.USER_DATA_DIR;
    else process.env.USER_DATA_DIR = prev;
    rmSync(dir, {recursive:true,force:true});
  });
}
const click = () => ({ stopPropagation() {}, preventDefault() {} });

test('profile switch reflects persisted pool state and available count; turning off keeps manual pins', async t => {
  fixture(t);
  routing.learnThreadOwner('manual', 'alpha');
  routing.learnThreadOwner('automatic', 'beta', true);
  const ui = mount(routing.setAutoRoute);
  const first = ui.render();
  assert.equal(first.role, 'switch');
  assert.equal(first['aria-label'], 'Пул подписок');
  assert.equal(first['aria-checked'], true);
  ui.effects.at(-1)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.render()['aria-description'], 'Доступно 1 из 2');
  await first.onClick(click());
  assert.deepEqual(ui.events, ['cxp-pool-changed']);
  assert.equal(ui.render()['aria-checked'], false);
  assert.equal(mount(routing.setAutoRoute).render()['aria-checked'], false);
  assert.equal(routing.ownerOf('manual'), 'alpha');
  assert.equal(routing.read().poolAssigned.automatic, true);
  routing.learnThreadOwner('automatic', 'beta');
  assert.deepEqual(routing.read().poolAssigned, {});
  routing.learnThreadOwner('old', 'beta', true);
  routing.forgetThreadOwner('old');
  assert.deepEqual(routing.read().poolAssigned, {});
});

test('rapid clicks save once; failed writes keep the prior selection with an error', async t => {
  fixture(t);
  const pending = Promise.withResolvers();
  let calls = 0;
  const ui = mount(() => { calls++; return pending.promise; });
  const row = ui.render();
  const first = row.onClick(click());
  await row.onClick(click());
  assert.equal(calls, 1);
  assert.equal(ui.render()['aria-busy'], true);
  pending.reject(Error('write failed'));
  await first;
  assert.equal(ui.render()['aria-checked'], true);
  assert.equal(ui.render()['aria-description'], 'Не удалось сохранить выбор');
  assert.deepEqual(ui.events, []);
});
