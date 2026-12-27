const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { utility } = require('../hub/owl.cjs');
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  const view = {
    accounts: [{ id: 'native', planType: 'plus', usageWindows: {} }, { id: 'other', planType: 'plus', usageWindows: {} }],
    defaultAccountId: 'native',
    activeAccountId: 'native',
  };
  const sent = [];
  const pinned = new Map([['second', 'other']]);
  const port = new EventEmitter();
  let resolveActivation;
  function activate(threadId) {
    return new Promise(resolve => {
      resolveActivation = resolve;
      port.emit('message', { data: { id: -1, op: 'activate-thread', args: [threadId] } });
    });
  }
  port.start = () => {};
  port.postMessage = ({ id, op, args, value: response }) => {
    if (id === -1) return resolveActivation(response);
    const [key, transient] = args;
    let value;
    switch (op) {
      case 'route':
        value = null;
        break;
      case 'view':
        value = view;
        break;
      case 'resolve': {
        const threadId = typeof key === 'object' && key ? key.threadId : key ?? null;
        const owner = threadId ? pinned.get(threadId) ?? null : null;
        const available = owner && view.accounts.some((a) => a.id === owner);
        value = available
          ? { accountId: owner, owner, source: 'owner', reassign: false }
          : { accountId: view.defaultAccountId, owner, source: threadId ? 'route' : 'new', reassign: false };
        break;
      }
      case 'can-activate':
        value = true;
        break;
      case 'prepare':
        value = { ok: view.accounts.some((a) => a.id === key), credentials: { chatgptAccountId: key } };
        break;
      case 'commit':
        view.activeAccountId = key;
        if (!transient) view.defaultAccountId = key;
        value = { ok: true, view };
        break;
      case 'learn':
        if (key && args[1] && !pinned.has(key)) pinned.set(key, args[1]);
        value = true;
        break;
      case 'catalog':
        value = [{ model: 'cxp/example/mock' }];
        break;
      case 'mark-failed':
        value = true;
        break;
      default:
        throw Error(op);
    }
    queueMicrotask(() => port.emit('message', { data: { id, value: structuredClone(value) } }));
  };
  let notify;
  const host = utility();
  host.attachPort(port);
  const c = {
    hostId: 'local',
    options: { transport: { kind: 'stdio' } },
    isLocalAppServerConnection: () => true,
    async sendAppServerRequest(method, params) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      assert.equal(method, 'account/login/start');
      sent.push(params.chatgptAccountId);
      return { type: 'chatgptAuthTokens' };
    },
  };
  host.connect(c);
  const client = {
    async sendRequest(method, p) {
      if (method === 'model/list') return { data: [{ model: 'native' }] };
      sent.push(p.threadId);
      return { ok: true };
    },
  };
  host.install({
    hostId: 'local',
    requestClient: client,
    addNotificationCallback(_, cb) {
      notify = cb;
    },
  });
  return {
    host,
    activate,
    view,
    sent,
    client,
    connection: c,
    pinned,
    end: (threadId) => notify({ method: 'turn/completed', params: { threadId } }),
  };
}

test('Pinned account is used for one turn, overlapping account is blocked and default stays intact', async () => {
  const { view, sent, client, end, activate } = fixture();
  assert.equal((await activate('second')).ok, true);
  await client.sendRequest('turn/start', { threadId: 'second' });
  assert.equal(view.activeAccountId, 'other');
  assert.equal(view.defaultAccountId, 'native');
  await assert.rejects(client.sendRequest('turn/start', { threadId: 'first' }), /active turn/);
  end('second');
  await tick();
  assert.equal(view.defaultAccountId, 'native');
  // Navigation selects the account before the next manager RPC.
  assert.equal((await activate('first')).ok, true);
  await client.sendRequest('turn/start', { threadId: 'first' });
  assert.equal(view.activeAccountId, 'native');
  assert.deepEqual(sent, ['other', 'second', 'native', 'first']);
});

test('Unknown account or failed login cannot send the pinned message', async () => {
  const { view, sent, client, connection, activate } = fixture();
  connection.sendAppServerRequest = async (method) =>
    method === 'account/read' ? { account: { type: 'chatgpt' } } : { type: 'rejected' };
  assert.match((await activate('second')).error, /Unexpected/);
  await assert.rejects(client.sendRequest('turn/start', { threadId: 'second' }), /подписк/i);
  assert.equal(view.activeAccountId, 'native');
  assert.deepEqual(sent, []);
});

test('Durable WebSocket connection does not replace the local stdio engine', async () => {
  const { host, view, sent, client, activate } = fixture();
  host.connect({
    hostId: 'durable',
    options: { transport: { kind: 'websocket' } },
    isLocalAppServerConnection: () => true,
    async sendAppServerRequest() {
      throw Error('durable connection must not receive account/login/start');
    },
  });
  assert.equal((await activate('second')).ok, true);
  await client.sendRequest('turn/start', { threadId: 'second' });
  assert.equal(view.activeAccountId, 'other');
  assert.deepEqual(sent, ['other', 'second']);
});

test('Provider catalog extends the native engine list', async () => {
  const { client } = fixture();
  assert.deepEqual(
    (await client.sendRequest('model/list', {})).data.map((x) => x.model),
    ['native', 'cxp/example/mock'],
  );
});

test('durable Dot guards pending RPC and active turn without taking ownership of local stdio', async () => {
  const { host, activate, pinned, sent } = fixture();
  await tick();
  const reply = Promise.withResolvers();
  let notify;
  const client = {
    async sendRequest(method) {
      sent.push(method);
      if (method === 'thread/startAeon') return reply.promise;
      return { ok: true };
    },
  };
  host.install({
    hostId: 'durable', requestClient: client,
    addNotificationCallback(_, cb) { notify = cb; },
  });
  const create = client.sendRequest('thread/startAeon', {});
  assert.equal((await activate('second')).busy, true);
  reply.resolve({ thread: { id: 'dot' } });
  await create;
  await client.sendRequest('turn/start', { threadId: 'dot' });
  assert.equal((await activate('second')).busy, true);
  notify({ method: 'turn/completed', params: { threadId: 'dot', turn: { error: { codexErrorInfo: 'usageLimitExceeded' } } } });
  assert.equal((await activate('second')).ok, true);
  await assert.rejects(client.sendRequest('turn/start', { threadId: 'dot' }), /Dot/);
  assert.equal(pinned.has('dot'), false);
  assert.deepEqual(sent, ['thread/startAeon', 'turn/start', 'other']);
});
