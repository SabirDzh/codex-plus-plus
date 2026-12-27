'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../hub/store.cjs');
const tokens = require('../hub/tokens.cjs');
const probe = require('../hub/probe.cjs');
const routing = require('../hub/routing.cjs');
const usage = require('../hub/usage.cjs');
const limits = require('../hub/rate-limits.cjs');
const guard = require('../hub/request-guard.cjs');

const week = (usedPercent = 42) => ({ usedPercent, windowDurationMins: 10080, resetsAt: 1900000000 });
const short = (usedPercent = 20) => ({ usedPercent, windowDurationMins: 300, resetsAt: 1899999000 });
function setup(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxp-limits-'));
  process.env.USER_DATA_DIR = dir;
  process.env.CODEX_HOME = path.join(dir, 'home');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.write({ accounts: [{ id: 'one', accountId: 'owner', planType: 'pro', ...overrides }] });
  t.mock.method(globalThis, 'fetch', () => { throw Error('Test must stay offline'); });
  t.mock.method(tokens, 'accessTokenFor', async () => 'fixture');
}

test('a missing snapshot creates no window and no percentage', () => {
  assert.deepEqual(limits.usageWindowsForAccount({ planType: 'pro' }), { fiveHour: null, weekly: null, other: [] });
  assert.equal(limits.normalizeRateLimits({ primary: {} }).usageWindows.other.length, 0);
});

test('Pro ×20 has a relative display weight only, real weekly snapshots govern availability', t => {
  setup(t);
  store.upsertAccount({ id: 'two', accountId: 'other', planType: 'plus' });
  const [pro, plus] = store.publicView().accounts;
  assert.equal(pro.planWeight / plus.planWeight, 20);
  for (const [percent, expected] of [[37, true], [100, false], [0, true]]) {
    const rateLimits = { limitId: 'codex', planType: 'pro', primary: week(percent), secondary: null };
    store.updateAccount('one', limits.fromServer({ rateLimits, ordinaryUsageAllowed: true }));
    const account = store.publicView().accounts[0];
    assert.equal(account.usageWindows.fiveHour, null);
    assert.equal(account.usageWindows.weekly.usedPercent, percent);
    assert.equal(routing.poolMembers([account]).length > 0, expected);
  }
});

test('explicit backend restrictions survive partial reads and are cleared only by a matching positive read', t => {
  setup(t);
  function apply(ordinaryUsageAllowed, spendControlReached, percent) {
    const raw = { limitId: 'codex', primary: week(percent), spendControlReached };
    store.updateAccount('one', limits.fromServer({ rateLimits: raw, ordinaryUsageAllowed }));
    return routing.poolMembers(store.accounts()).length;
  }
  assert.equal(apply(false, null, 37), 0);
  assert.equal(apply(null, null, 0), 0);
  assert.equal(apply(true, true, 0), 0);
  assert.equal(apply(true, null, 0), 0);
  assert.equal(apply(true, false, 0), 1);
});

test('the Codex bucket takes priority over an unrelated model and a missing legacy field', t => {
  setup(t);
  for (const key of ['primary', 'secondary']) {
    const snapshot = limits.fromServer({ rateLimits: { limitId: 'other', primary: short(100) },
      rateLimitsByLimitId: { codex: { [key]: week() }, other: { primary: short(100) } } });
    store.updateAccount('one', snapshot);
    const [account] = store.publicView().accounts;
    assert.equal(account.usageWindows.fiveHour, null);
    assert.equal(account.usageWindows.weekly.usedPercent, 42);
    assert.equal(account.usageWindows.weekly.resetAt, 1900000000000);
    assert.equal(routing.poolMembers([account]).length, 1);
  }
  assert.equal(limits.fromServer({ rateLimitsByLimitId: { other: { primary: short() } } }), null);
});

test('weekly-only Pro, dual limits, and exhaustion are data driven, regardless of field order', () => {
  for (const [planType, primary, secondary, expected] of [
    ['pro', week(80), null, true], ['pro', null, week(100), false], ['plus', short(100), week(20), false],
    ['plus', week(100), short(5), false], ['plus', week(10), short(5), true],
    ['pro', week(30), short(100), false],
  ]) {
    const account = { id: 'one', planType, ...limits.normalizeRateLimits({ primary, secondary }) };
    assert.equal(!!routing.poolMembers([account]).length, expected);
  }
});

test('a failed probe preserves exhaustion and stops a repeated forced refresh', async t => {
  setup(t, limits.normalizeRateLimits({ primary: week(100) }));
  let probes = 0;
  t.mock.method(probe, 'readUsage', async entries => { probes += entries.length; return new Map(); });
  await usage.refreshAll({ force: true });
  await usage.refreshAll({ force: true });
  assert.equal(probes, 1);
  assert.equal(routing.poolMembers(store.accounts()).length, 0);
  assert.ok(store.publicView().accounts[0].usageError);
});

test('a delayed success does not erase a newer access denial', async t => {
  setup(t);
  t.mock.method(probe, 'readUsage', async () => {
    store.pauseRequests(store.findAccount('one'), { kind: 'denied' });
    return new Map([['one', { ...limits.normalizeRateLimits({ primary: week(90) }), usageAt: Date.now() }]]);
  });
  await usage.refreshAll();
  assert.equal(store.publicView().accounts[0].pause.kind, 'denied');
  assert.equal(routing.poolMembers(store.accounts()).length, 0);
});

test('Retry-After supports seconds, HTTP dates and structured app-server errors', () => {
  const now = 1900000000000;
  for (const error of [
    { status: 429, headers: new Headers({ 'retry-after': '300' }) },
    { status: 429, headers: new Headers({ 'retry-after': new Date(now + 300000).toUTCString() }) },
    { code: 'rate_limit_exceeded', data: { retryAfterMs: 300000 } },
    { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429, retryAfter: 300 } } },
  ]) assert.deepEqual(guard.classify(error, now), { kind: 'limited', until: now + 300000 });
  assert.equal(guard.classify({ code: 'account_deactivated' }).kind, 'denied');
  assert.equal(guard.classify({ code: 'refresh_token_reused' }).kind, 'reauth');
  assert.equal(guard.classify({ message: 'invalid prompt' }), null);
  assert.equal(guard.classify({ message: 'invalid entry on line 403' }), null);
  assert.equal(guard.classify({ message: 'HTTP 403 Forbidden' }).kind, 'denied');
  assert.equal(guard.classify({ message: '429 Too Many Requests' }).kind, 'limited');
  assert.equal(guard.classify({ message: 'quota', retryAfter: 500 }, now).until, now + 500000);
});

test('timed holds survive store reloads, block force and cannot be shortened by a late response', async t => {
  setup(t, { refreshToken: 'fixture' });
  const until = Date.now() + 3600000;
  store.pauseRequests(store.findAccount('one'), { kind: 'limited', until });
  store.pauseRequests(store.findAccount('one'), { kind: 'limited', until: Date.now() + 1000 });
  t.mock.method(probe, 'readUsage', async () => assert.fail('must not probe'));
  await usage.refreshAll({ force: true });
  assert.equal(tokens.accessTokenFor.mock.callCount(), 0);
  const [account] = store.publicView().accounts;
  assert.equal(account.pause.until, until);
  assert.equal(routing.poolMembers([account]).length, 0);
  assert.equal(guard.active(store.findAccount('one'), until + 1), null);
});

test('denial and expired login are bound to a credential generation and expose no secrets', t => {
  setup(t, { accessToken: 'old', refreshToken: 'fixture' });
  const old = store.findAccount('one');
  store.pauseRequests(old, { kind: 'denied' });
  assert.deepEqual(store.publicView().accounts[0].pause, { kind: 'denied' });
  assert.equal(JSON.stringify(store.publicView()).includes('generation'), false);
  store.upsertAccount({ ...old, refreshToken: 'renewed' });
  assert.equal(guard.active(store.findAccount('one')), null);
  assert.equal(store.pauseRequests(old, { kind: 'denied' }), false);
});

test('a 429 returned by the OAuth server prevents repeated token refreshes', async t => {
  setup(t, { refreshToken: 'fixture', expiresAt: 0 });
  let attempts = 0;
  globalThis.fetch.mock.mockImplementation(async () => {
    attempts++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '300' } });
  });
  await assert.rejects(tokens.credentialsFor('one'), /refresh/);
  assert.equal(await tokens.credentialsFor('one'), null);
  assert.equal(attempts, 1);
  assert.equal(store.publicView().accounts[0].pause.kind, 'limited');
});

test('one probe after the pause recovers the subscription even with concurrent callers', async t => {
  setup(t, { requestPause: { kind: 'limited', attempts: 1, until: Date.now() - 1 } });
  let probes = 0;
  t.mock.method(probe, 'readUsage', async () => {
    probes++;
    return new Map([['one', { ...limits.normalizeRateLimits({ secondary: week(38) }), usageAt: Date.now() }]]);
  });
  await Promise.all(Array.from({ length: 10 }, () => usage.refreshAll()));
  assert.equal(probes, 1);
  assert.equal(store.findAccount('one').requestPause, null);
  assert.equal(store.publicView().accounts[0].usageWindows.weekly.usedPercent, 38);
});
