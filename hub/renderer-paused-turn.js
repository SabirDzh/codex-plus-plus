// Only an explicit action in the focused chat can start a continuation.
(() => {
  const api = globalThis.__codexpp;
  if (location.protocol !== 'app:' || location.hostname !== '-' || !api?.owl || globalThis.__cxpPauses) return;
  globalThis.__cxpPauses = true;
  const current = () => globalThis.__cxpActiveThreadId;
  let banner, sequence = 0, timer, pending, previous, error;
  function element(tag, text, css) {
    const node = document.createElement(tag);
    node.textContent = text;
    node.style.cssText = css;
    return node;
  }
  function hide() {
    clearTimeout(timer);
    banner?.remove();
    banner = previous = null;
  }
  function display(thread, view) {
    const waiting = pending === thread;
    const message = error?.key === view.key ? error.text :
      view.blocked && view.until > Date.now()
        ? 'Повторить можно после ' + new Date(view.until).toLocaleString('ru-RU', { day: 'numeric',
          month: 'short', hour: '2-digit', minute: '2-digit' })
        : view.blocked ? 'Проверьте доступ в меню «Аккаунты».'
        : view.changed ? 'Если продолжить, контекст чата будет отправлен через другой аккаунт.'
        : view.kind === 'limited' ? 'Сервис временно ограничил запросы.' : 'Лимит подписки исчерпан.';
    const revision = JSON.stringify([thread, view, waiting, message]);
    if (previous === revision) return;
    hide();
    previous = revision;
    banner = element('section', '', 'position:fixed;top:56px;left:50%;transform:translateX(-50%);' +
      'display:flex;align-items:center;gap:14px;max-width:calc(100vw - 32px);width:max-content;' +
      'z-index:1000;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:16px;' +
      'background:var(--color-background-surface,Canvas);color:var(--color-text,CanvasText);' +
      'box-shadow:0 6px 24px #0002;padding:12px 14px;font-size:13px;line-height:1.4;-webkit-app-region:no-drag');
    banner.dataset.cxpPaused = '';
    banner.setAttribute('role', 'status');
    const text = element('div', '', 'max-width:320px');
    text.append(element('strong', 'Задача на паузе', 'font-weight:600'),
      element('div', message, 'opacity:.8;margin-top:2px'));
    const button = element('button', waiting ? 'Проверяю…' : view.changed ? 'Продолжить здесь' : 'Продолжить',
      'border-radius:18px;padding:7px 14px;background:CanvasText;color:Canvas;font-weight:500;white-space:nowrap;cursor:pointer');
    button.disabled = waiting || view.blocked;
    if (button.disabled) button.style.cssText += ';opacity:.45;cursor:default';
    const close = element('button', '×', 'font-size:20px;opacity:.7;padding:4px;cursor:pointer');
    close.setAttribute('aria-label', 'Скрыть паузу');
    close.disabled = waiting;
    async function act(op, event) {
      if (!event.isTrusted || pending || thread !== current() || !document.hasFocus()) return;
      pending = thread;
      error = null;
      display(thread, view);
      try {
        const ok = await api.owl(op, { thread, key: view.key, target: view.target });
        if (!ok) error = { key: view.key, text: 'Проверьте лимиты и последний ответ в чате.' };
      } catch {
        error = { key: view.key, text: 'Проверьте состояние чата перед повтором.' };
      } finally {
        pending = null;
        refresh();
      }
    }
    button.onclick = event => act('continue-turn', event);
    close.onclick = event => act('dismiss-pause', event);
    banner.append(text, button, close);
    document.body.append(banner);
  }
  async function refresh() {
    const thread = current(), seq = ++sequence;
    if (!thread || document.visibilityState !== 'visible') return hide();
    const view = await api.owl('paused-turn', { thread }).catch(() => null);
    if (seq !== sequence || current() !== thread) return;
    if (!view) return hide();
    display(thread, view);
    clearTimeout(timer);
    timer = setTimeout(refresh, Math.min(30000, view.until > Date.now() ? view.until - Date.now() + 100 : 30000));
  }
  globalThis.addEventListener('cxp-current-thread', () => { hide(); refresh(); });
  for (const event of ['focus', 'cxp-pause-changed', 'cxp-pool-changed']) globalThis.addEventListener(event, refresh);
  document.addEventListener('visibilitychange', refresh);
  refresh();
})();
