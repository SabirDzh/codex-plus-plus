'use strict';
// No server error text, account details or response bodies are persisted.
const { createHash } = require('node:crypto');
const MIN_WAIT = 75000;
const MAX_BACKOFF = 30 * 60000;

function retryAt(value, now) {
  if (value == null || value === '') return 0;
  const seconds = Number(value);
  const at = Number.isFinite(seconds) ? now + Math.ceil(seconds * 1000) : Date.parse(String(value));
  return Number.isFinite(at) && at > now && at <= 8640000000000000 ? at : 0;
}

function classify(error, now = Date.now()) {
  if (!error) return null;
  const data = error.data ?? {};
  const info = error.codexErrorInfo ?? error.errorInfo ?? error.codex_error_info ?? data.codexErrorInfo;
  const detail = info?.httpConnectionFailed ?? info?.responseStreamConnectionFailed ??
    info?.responseStreamDisconnected ?? info?.responseTooManyFailedAttempts ?? info;
  const message = typeof error === 'string' ? error : error.message;
  const http = String(message ?? '').match(/(?:^\s*|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|response)[:=\s]+)(401|403|429|50[0234])\b/i);
  const status = Number(error.status ?? error.statusCode ?? error.httpStatusCode ?? detail?.httpStatusCode ??
    data.status ?? data.httpStatusCode ?? http?.[1] ?? error.code);
  const code = [error.code, data.code, data.error?.code, typeof info === 'string' ? info : Object.keys(info ?? {}).join(' '),
    message].filter(x => typeof x === 'string').join(' ').slice(0, 1536);
  let kind;
  if (status === 403 || /account[_ ]?(?:suspended|deactivated|disabled|banned)|deactivated_workspace|access[_ ]denied|workspace[_ ]deactivated|account[_ ]blocked/i.test(code))
    kind = 'denied';
  else if (status === 401 || /invalid_grant|refresh_token_(?:reused|expired|revoked)|unauthorized|authentication_required/i.test(code))
    kind = 'reauth';
  else if (status === 429 || /too many requests|rate[_ ]?limit(?:ed|[_ ]exceeded|Exceeded)/i.test(code))
    kind = 'limited';
  else if ([500, 502, 503, 504].includes(status) || /serverOverloaded|service_unavailable/i.test(code))
    kind = 'busy';
  if (kind === 'denied' || kind === 'reauth') return { kind };
  const ms = error.retryAfterMs ?? data.retryAfterMs ?? detail?.retryAfterMs;
  const until = Math.max(
    retryAt(error.headers?.get?.('retry-after') ?? error.headers?.['retry-after'] ?? error.headers?.['Retry-After'], now),
    retryAt(error.retryAfter ?? error.retry_after ?? data.retryAfter ?? data.retry_after ?? detail?.retryAfter, now),
    retryAt(Number(ms) / 1000, now),
  );
  if (!kind && !until) return null;
  return { kind: kind ?? 'limited', until };
}

function backoff(attempt, now = Date.now()) {
  const delay = Math.min(MAX_BACKOFF, MIN_WAIT * 2 ** Math.min(5, attempt - 1));
  return now + delay + Math.floor(Math.random() * 5000);
}

function generation(account) {
  // A native slot can be signed in again outside the app. A new login
  // ends an authentication hold. Time-based server delays survive it.
  return createHash('sha256').update(account.refreshToken || account.accessToken || '').digest('hex');
}

function active(account, now = Date.now()) {
  const pause = account?.requestPause;
  if (!pause) return null;
  if (pause.kind === 'reauth' || pause.kind === 'denied')
    return pause.generation === generation(account) ? { kind: pause.kind } : null;
  return pause.until > now ? { kind: pause.kind, until: pause.until } : null;
}

function next(account, signal, now = Date.now()) {
  if (!['denied', 'reauth', 'limited', 'busy'].includes(signal?.kind)) return null;
  const kind = signal.kind;
  const previous = account.requestPause;
  if (active(account, now) && !previous.until) return previous;
  if (kind === 'denied' || kind === 'reauth') return { kind, generation: generation(account) };
  const attempts = previous?.kind === kind && previous.until > now - MAX_BACKOFF
    ? Math.min(6, (previous.attempts || 0) + 1) : 1;
  const until = Math.max(backoff(attempts, now), previous?.until || 0, Number.isFinite(signal.until) ? signal.until : 0);
  return { kind, attempts, until };
}

// Backend permission and spending controls are independent of percentages
// and timed HTTP errors. Keep quota reads available to observe recovery.
function restricted(account) {
  return account?.usageRestricted === true || account?.ordinaryUsageAllowed === false ||
    account?.spendControlReached === true;
}

module.exports = { classify, backoff, active, next, restricted };
