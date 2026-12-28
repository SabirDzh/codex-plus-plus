(() => {
  if (location.protocol !== 'app:' || location.hostname !== '-' || window.top !== window) return;
  if (globalThis.__cxpAccountsSubmenuInstalled) return true;
  globalThis.__cxpAccountsSubmenuInstalled = true;

  const CSS = `
  .cxp-accounts-trigger {
    display: flex; align-items: center; gap: 8px;
    margin: 2px 4px; padding: 6px 8px; border-radius: 6px;
    cursor: default; user-select: none;
    color: var(--color-text-primary, #eee);
    font-size: 13px; line-height: 18px;
  }
  .cxp-accounts-trigger:hover, .cxp-accounts-trigger.open {
    background: var(--color-surface-tertiary, rgba(255,255,255,.08));
  }
  .cxp-accounts-trigger-icon { display: flex; width: 16px; height: 16px; align-items: center; justify-content: center; flex: none; color: var(--color-text-secondary, #aaa); }
  .cxp-accounts-trigger-label { flex: 1; min-width: 0; }
  .cxp-accounts-trigger-count { color: var(--color-text-secondary, #aaa); font-size: 11px; font-variant-numeric: tabular-nums; }
  .cxp-accounts-trigger-chevron { color: var(--color-text-secondary, #aaa); font-size: 15px; line-height: 1; }
  .cxp-acct-panel {
    position: fixed; z-index: 2147483600; display: none;
    width: 492px; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px); overflow-y: auto;
    padding: 10px; border-radius: 12px;
    border: 1px solid var(--color-border-subtle, #3a3b3d);
    background: var(--color-surface-elevated-secondary, #1f2022);
    box-shadow: 0 14px 42px rgba(0,0,0,.48);
    color: var(--color-text-primary, #eee);
    font-family: inherit;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    box-sizing: border-box;
  }
  .cxp-acct-panel.open { display: grid; }
  .cxp-acct-panel::before { content: ""; position: absolute; left: -14px; top: 0; bottom: 0; width: 14px; }
  .cxp-acct-card {
    min-width: 0; padding: 10px; border-radius: 10px;
    border: 1px solid var(--color-border-subtle, #3a3b3d);
    background: var(--color-surface-secondary, #232426);
    display: flex; flex-direction: column; gap: 7px;
    text-align: left; box-sizing: border-box;
    transition: background-color .12s ease, border-color .12s ease;
  }
  .cxp-acct-card:hover { background: var(--color-surface-tertiary, #2c2d30); border-color: rgba(255,255,255,.16); }
  .cxp-acct-top { display: flex; align-items: flex-start; gap: 7px; min-width: 0; }
  .cxp-acct-avatar {
    width: 18px; height: 18px; border-radius: 50%; flex: none; margin-top: 1px;
    display: flex; align-items: center; justify-content: center;
    font-size: 9px; line-height: 1; font-weight: 500;
  }
  .cxp-acct-main { flex: 1; min-width: 0; }
  .cxp-acct-name-row { display: flex; align-items: center; min-width: 0; gap: 4px; }
  .cxp-acct-name { font-size: 13px; font-weight: 500; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cxp-acct-plan { flex: none; font-size: 11px; color: var(--color-text-secondary, #aaa); white-space: nowrap; }
  .cxp-acct-email { display: block; margin-top: 1px; font-size: 10px; line-height: 1.3; color: var(--color-text-secondary, #a0a0a4); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cxp-acct-badge { flex: none; font-size: 9px; line-height: 14px; padding: 0 4px; border-radius: 4px; border: 1px solid var(--color-border-subtle, #3a3b3d); color: var(--color-text-secondary, #aaa); }
  .cxp-acct-actions { display: flex; align-items: center; gap: 5px; flex: none; color: var(--color-text-secondary, #aaa); }
  .cxp-acct-check { display: flex; align-items: center; color: var(--color-text-primary, #eee); }
  .cxp-acct-usage { display: flex; gap: 6px; min-width: 0; }
  .cxp-acct-status { font-size: 11px; line-height: 15px; color: var(--color-text-secondary, #aaa); }
  .cxp-acct-status[data-warning] { color: var(--color-chart-orange, #e9a365); }
  .cxp-usage-card { flex: 1; min-width: 0; padding: 3px 5px; border-radius: 6px; border: 1px solid var(--color-border-subtle, #38393b); background: var(--color-surface-tertiary, #2b2c2e); }
  .cxp-usage-row { display: flex; align-items: baseline; justify-content: space-between; gap: 3px; }
  .cxp-usage-label { font-size: 9px; line-height: 13px; color: var(--color-text-primary, #eee); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cxp-usage-pct { flex: none; font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums; color: var(--color-text-primary, #eee); }
  .cxp-usage-reset { display: block; margin-top: 1px; font-size: 9px; line-height: 12px; color: var(--color-text-secondary, #999); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cxp-acct-bars { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .cxp-usage-bar { min-width: 0; }
  .cxp-usage-bar-head { display: flex; align-items: baseline; justify-content: space-between; gap: 4px; }
  .cxp-usage-track { height: 3px; margin-top: 2px; border-radius: 2px; overflow: hidden; background: var(--color-border-subtle, #3a3b3d); }
  .cxp-usage-fill { height: 100%; border-radius: 2px; }
  .cxp-accounts-empty { grid-column: 1 / -1; padding: 10px; font-size: 12px; color: var(--color-text-secondary, #aaa); }
  .cxp-accounts-error { grid-column: 1 / -1; padding: 2px 4px; color: #ff7a7a; font-size: 11px; }
  `;

  if (!document.getElementById('cxp-accounts-submenu-style')) {
    const style = document.createElement('style');
    style.id = 'cxp-accounts-submenu-style';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  const TONES = ['--color-chart-green', '--color-chart-blue', '--color-chart-yellow', '--color-chart-red', '--color-chart-orange'];
  const PLANS = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };

  let panel = null;
  let trigger = null;
  let currentMenu = null;
  let hideTimer = null;
  let isOpen = false;
  let lastSignature = '';
  let refreshToken = 0;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function svgIcon(kind) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.5');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('d', kind === 'check'
        ? 'M4.5 10.5l3.5 3.5 7.5-8'
        : 'M7.25 9.25a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM2.75 16c.55-2.1 2.05-3.3 4.5-3.3s3.95 1.2 4.5 3.3M13 8.5a2 2 0 1 0 0-4M14.25 11.6c1.4.25 2.4 1.1 2.9 2.6');
    svg.appendChild(path);
    return svg;
  }

  function isProfileMenu(menu) {
    return Boolean(menu && menu.querySelector('[style*="--color-chart"]') && /Usage remaining|\b\d+ connected\b|Аккаунт/i.test(menu.innerText || ''));
  }

  function findProfileMenu() {
    return [...document.querySelectorAll('[role="menu"]')].find(isProfileMenu) || null;
  }

  function planLabel(value) {
    if (!value) return '';
    const key = String(value).toLowerCase();
    return Object.hasOwn(PLANS, key) ? PLANS[key] : String(value);
  }

  function resetLabel(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const now = new Date();
    const time = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(date);
    if (date.toDateString() === now.toDateString()) return time;
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    if (date.toDateString() === tomorrow.toDateString()) return 'Завтра ' + time;
    return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date);
  }

  function windowsOf(account) {
    const out = [];
    const add = (window, kind) => {
      if (window && typeof window === 'object' && (typeof window.usedPercent === 'number' || typeof window.resetAt === 'number' || typeof window.windowMins === 'number')) {
        out.push({ kind, window });
      }
    };
    const raw = account && account.usageWindows;
    if (raw && typeof raw === 'object') {
      add(raw.fiveHour, 'fiveHour');
      add(raw.weekly, 'weekly');
      if (Array.isArray(raw.other)) raw.other.forEach((window) => add(window, 'other'));
    }
    if (!out.length && (typeof account?.usedPercent === 'number' || typeof account?.resetAt === 'number')) {
      const kind = account.windowMins === 300 ? 'fiveHour' : account.windowMins === 10080 ? 'weekly' : 'other';
      out.push({ kind, window: { usedPercent: account.usedPercent, resetAt: account.resetAt, windowMins: account.windowMins } });
    }
    return out;
  }

  function windowLabel(kind) {
    if (kind === 'fiveHour') return '5 часов';
    if (kind === 'weekly') return 'Неделя';
    return 'Лимит';
  }

  function leftPercent(window) {
    return typeof window?.usedPercent === 'number' && Number.isFinite(window.usedPercent) &&
      window.usedPercent >= 0 && window.usedPercent <= 100
      ? 100 - window.usedPercent
      : null;
  }

  function remaining(left) {
    if (left == null) return '—';
    if (left > 0 && left < 1) return '<1%';
    return Math.floor(left) + '%';
  }

  function status(account, measured) {
    const pause = account.pause;
    if (pause?.kind === 'denied') return 'Сервис ограничил доступ. Проверьте аккаунт.';
    if (pause?.kind === 'reauth' || account.sessionUnavailable) return 'Нужен повторный вход';
    if (pause?.until) return resetLabel(pause.until) ? 'Пауза до ' + resetLabel(pause.until) : 'Время окончания паузы неизвестно';
    if (account.usageRestricted) return 'Сервис ограничил использование подписки';
    if (account.usageError) return measured ? 'Последний замер. Обновить не удалось.' : 'Лимиты временно недоступны';
    return measured ? '' : 'Лимиты пока не получены';
  }

  function makeAvatar(account, index) {
    const node = el('span', 'cxp-acct-avatar', String(account.label || account.email || account.id || '?').trim().slice(0, 1).toUpperCase());
    const tone = TONES[index % TONES.length];
    node.style.backgroundColor = `color-mix(in srgb, var(${tone}, #8a8a8a) 20%, transparent)`;
    node.style.color = `var(${tone}, #b4b4b4)`;
    return node;
  }

  function makeUsageCard(entry) {
    const card = el('div', 'cxp-usage-card');
    const row = el('div', 'cxp-usage-row');
    const left = leftPercent(entry.window);
    row.append(el('span', 'cxp-usage-label', windowLabel(entry.kind)), el('span', 'cxp-usage-pct', remaining(left)));
    card.title = windowLabel(entry.kind) + ' · осталось ' + remaining(left);
    card.append(row);
    const reset = resetLabel(entry.window.resetAt);
    if (reset) card.append(el('span', 'cxp-usage-reset', reset));
    return card;
  }

  function makeUsageBar(entry, index) {
    const wrap = el('div', 'cxp-usage-bar');
    const head = el('div', 'cxp-usage-bar-head');
    const left = leftPercent(entry.window);
    const reset = resetLabel(entry.window.resetAt);
    head.append(el('span', 'cxp-usage-label', windowLabel(entry.kind)));
    if (reset) head.append(el('span', 'cxp-usage-reset', reset));
    head.append(el('span', 'cxp-usage-pct', remaining(left)));
    const track = el('div', 'cxp-usage-track');
    const fill = el('div', 'cxp-usage-fill');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', windowLabel(entry.kind) + ' · осталось');
    if (left != null) track.setAttribute('aria-valuenow', String(left));
    fill.style.width = `${left == null ? 0 : Math.min(100, Math.max(0, left))}%`;
    fill.style.backgroundColor = `var(${TONES[index % TONES.length]}, #8a8a8a)`;
    track.append(fill);
    wrap.append(head, track);
    return wrap;
  }

  function makeAccountCard(account, index, context) {
    const card = el('div', 'cxp-acct-card');
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', `Аккаунт ${account.label || account.email || account.id}`);

    const top = el('div', 'cxp-acct-top');
    const main = el('div', 'cxp-acct-main');
    // This supplementary panel is informational only. Native stock controls stay in place.
    const nameRow = el('div', 'cxp-acct-name-row');
    const plan = planLabel(account.planType);
    const title = account.label || account.email || account.id;
    nameRow.append(el('span', 'cxp-acct-name', title));
    if (plan) nameRow.append(el('span', 'cxp-acct-plan', plan));
    nameRow.title = plan ? `${title} · ${plan}` : title;
    if (account.id === context.activeId) nameRow.append(el('span', 'cxp-acct-badge', 'Активен'));
    main.append(nameRow);
    if (account.email) main.append(el('span', 'cxp-acct-email', account.email));

    const actions = el('div', 'cxp-acct-actions');
    if (account.id === context.defaultId) {
      const check = el('span', 'cxp-acct-check');
      check.append(svgIcon('check'));
      actions.append(check);
    }
    top.append(makeAvatar(account, index), main, actions);
    card.append(top);

    const usage = el('div', context.viewMode === 'bars' ? 'cxp-acct-bars' : 'cxp-acct-usage');
    windowsOf(account).slice(0, 2).forEach((entry) => {
      usage.append(context.viewMode === 'bars' ? makeUsageBar(entry, index) : makeUsageCard(entry));
    });
    if (usage.childElementCount) card.append(usage);
    const measured = windowsOf(account).some(entry => leftPercent(entry.window) !== null);
    const label = status(account, measured);
    if (label) {
      const notice = el('div', 'cxp-acct-status', label);
      if (account.pause || account.usageError || account.usageRestricted) notice.dataset.warning = 'true';
      card.append(notice);
    }
    return card;
  }

  function ensurePanel() {
    if (panel) return panel;
    panel = el('div', 'cxp-acct-panel');
    panel.id = 'cxp-readonly-accounts';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'Сведения об аккаунтах, только чтение');
    panel.dataset.cxpAccountsPanel = 'true';
    panel.addEventListener('pointerenter', cancelHide);
    panel.addEventListener('pointerleave', scheduleHide);
    document.body.appendChild(panel);
    return panel;
  }

  function positionPanel() {
    if (!panel || !trigger || !isOpen) return;
    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = currentMenu?.getBoundingClientRect();
    const margin = 8;
    const gap = 8;
    const width = Math.min(492, window.innerWidth - margin * 2);
    panel.style.width = `${width}px`;
    let left = (menuRect ? menuRect.right : triggerRect.right) + gap;
    if (left + width > window.innerWidth - margin) left = Math.max(margin, window.innerWidth - margin - width);
    const height = panel.offsetHeight || 0;
    let top = triggerRect.top - 4;
    if (top + height > window.innerHeight - margin) top = Math.max(margin, window.innerHeight - margin - height);
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }

  async function refreshPanel(force = false) {
    if (!isOpen) return;
    const token = ++refreshToken;
    const api = globalThis.__codexpp;
    let view = null;
    try { view = api?.accountsSync?.() ?? null; } catch {}
    if (!isOpen || token !== refreshToken) return;
    const usable = view && !view.storageError && Array.isArray(view.accounts) &&
      view.accounts.every(account => account && typeof account === 'object' && !Array.isArray(account) &&
        typeof account.id === 'string' && Boolean(account.id.trim()) &&
        ['label','email','planType'].every(key => account[key] == null || typeof account[key] === 'string')) &&
      new Set(view.accounts.map(account => account.id)).size === view.accounts.length;
    const accounts = usable ? view.accounts : [];
    let viewMode = 'cards';
    try { viewMode = localStorage.getItem('codexpp.usageView') === 'bars' ? 'bars' : 'cards'; } catch {}
    let signature;
    try {
      signature = JSON.stringify({usable:Boolean(usable), defaultId:usable ? view.defaultAccountId : null,
        activeId:usable ? view.activeAccountId : null, viewMode,
        accounts:accounts.map(account => [account.id, account.label, account.email, account.planType,
          account.usedPercent, account.resetAt, account.windowMins, account.usageWindows, account.usageError,
          account.pause, account.sessionUnavailable, account.usageRestricted])});
    } catch { signature = null; }
    if (!force && signature === lastSignature) {
      positionPanel();
      return;
    }
    lastSignature = signature;
    ensurePanel();
    panel.replaceChildren();
    if (!usable || signature === null) panel.append(el('div', 'cxp-accounts-error', 'Не удалось подтвердить список аккаунтов. Состояние неизвестно.'));
    else {
      panel.append(el('div', 'cxp-accounts-empty', 'Только чтение. Изменения аккаунтов здесь недоступны.'));
      if (!accounts.length) panel.append(el('div', 'cxp-accounts-empty', 'Нет подключённых аккаунтов'));
      const defaultId = accounts.some(account => account.id === view.defaultAccountId) ? view.defaultAccountId : null;
      try {
        accounts.forEach((account, index) => panel.append(makeAccountCard(account, index, {defaultId, activeId:view.activeAccountId, viewMode})));
      } catch {
        panel.replaceChildren(el('div', 'cxp-accounts-error', 'Не удалось подтвердить сведения об аккаунтах. Состояние неизвестно.'));
      }
    }
    positionPanel();
  }

  function cancelHide() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function hidePanel() {
    cancelHide();
    isOpen = false;
    ++refreshToken;
    lastSignature = '';
    trigger?.classList.remove('open');
    trigger?.setAttribute('aria-expanded', 'false');
    if (panel) {
      panel.classList.remove('open');
      if (panel.childElementCount) panel.replaceChildren();
    }
  }

  function scheduleHide() {
    cancelHide();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (panel?.matches(':hover') || trigger?.matches(':hover')) return;
      hidePanel();
    }, 200);
  }

  async function openPanel() {
    if (!trigger || !currentMenu) return;
    cancelHide();
    if (isOpen) return;
    isOpen = true;
    trigger.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    const target = ensurePanel();
    target.replaceChildren(el('div', 'cxp-accounts-empty', 'Сведения уточняются…'));
    target.classList.add('open');
    await refreshPanel(true);
  }

  function decorateMenu(menu) {
    const root = menu.firstElementChild || menu;
    const rows = [...root.children].filter((node) => node.getAttribute('role') === 'menuitem' && node.querySelector('[style*="--color-chart"]'));
    let node = root.querySelector('[data-cxp-accounts-trigger]');
    if (!node) {
      node = el('div', 'cxp-accounts-trigger');
      node.dataset.cxpAccountsTrigger = 'true';
      node.setAttribute('role', 'button');
      node.tabIndex = 0;
      node.setAttribute('aria-expanded', 'false');
      node.setAttribute('aria-controls', 'cxp-readonly-accounts');
      const icon = el('span', 'cxp-accounts-trigger-icon');
      icon.append(svgIcon('people'));
      node.append(icon, el('span', 'cxp-accounts-trigger-label', 'Сведения об аккаунтах'), el('span', 'cxp-accounts-trigger-count', rows.length), el('span', 'cxp-accounts-trigger-chevron', '›'));
      node.addEventListener('pointerenter', () => { cancelHide(); openPanel(); });
      node.addEventListener('pointerleave', scheduleHide);
      node.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (isOpen) hidePanel(); else openPanel();
      });
      node.addEventListener('focus', () => { openPanel(); });
      node.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && isOpen) {
          event.preventDefault(); event.stopPropagation(); hidePanel(); return;
        }
        if (event.key !== 'ArrowRight' && event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        openPanel();
      });
      const firstRow = rows[0];
      if (firstRow) root.insertBefore(node, firstRow); else root.append(node);
    } else {
      const count = node.querySelector('.cxp-accounts-trigger-count');
      if (count && count.textContent !== String(rows.length)) count.textContent = String(rows.length);
    }
    trigger = node;
  }

  function sync() {
    const menu = findProfileMenu();
    if (!menu) {
      hidePanel();
      currentMenu = null;
      trigger = null;
      return;
    }
    if (menu !== currentMenu) {
      hidePanel();
      currentMenu = menu;
      trigger = null;
    }
    decorateMenu(menu);
    if (isOpen) {
      refreshPanel();
      positionPanel();
    }
  }

  let scheduled = false;
  const scheduleSync = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      sync();
    });
  };
  new MutationObserver(scheduleSync).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
  requestAnimationFrame(scheduleSync);
  return true;
})()
