// Serialized into Owl's own profile dropdown. Use its React instance so the
// switch follows the lifetime and theme of the menu (including account reload).
function poolSwitch(React, runtime, Icon) {
  const { jsx, jsxs } = runtime;
  return function SubscriptionPool({ autoRoute, onToggle, accounts }) {
    const [status, setStatus] = React.useState(null);
    const [pending, setPending] = React.useState(false);
    const [failed, setFailed] = React.useState(false);
    const [hover, setHover] = React.useState(false);
    const saving = React.useRef(false);
    React.useEffect(() => {
      let alive = true;
      // Opening the menu already refreshes usage. Only read the same in-memory
      // eligibility snapshot as the selector; never ask for credentials.
      globalThis.__codexpp.owl('pool-status').then(value => {
        if (alive) setStatus(value);
      }).catch(() => { if (alive) setStatus(null); });
      return () => { alive = false; };
    }, [accounts, autoRoute]);
    const toggle = async event => {
      event.stopPropagation();
      event.preventDefault();
      if (saving.current) return;
      saving.current = true;
      setPending(true);
      setFailed(false);
      try {
        await onToggle(!autoRoute);
      } catch {
        setFailed(true);
      } finally {
        saving.current = false;
        setPending(false);
      }
    };
    const stop = event => event.stopPropagation();
    const description = failed ? 'Не удалось сохранить выбор' : pending ? 'Сохранение…' :
      !autoRoute ? 'Ручной выбор аккаунта' :
      !status ? 'Автовыбор для чатов Codex' :
      !status.available ? 'Нет доступных подписок' :
      'Доступно ' + status.available + ' из ' + status.total;
    return jsxs('button', {
      type: 'button', role: 'switch', 'aria-checked': autoRoute, 'aria-busy': pending,
      'aria-label': 'Пул подписок', 'aria-description': description,
      'data-cxp-pool': 'true',
      title: 'Для локальных чатов Codex. При исчерпании лимита приложение выберет доступную подписку. Dots остаются у владельца.',
      onClick: toggle, onPointerDown: stop, onPointerUp: stop, onMouseDown: stop, onMouseUp: stop,
      onKeyDown: e => { if (e.key === ' ' || e.key === 'Enter') stop(e); },
      onMouseEnter: () => setHover(true), onMouseLeave: () => setHover(false),
      className: 'mx-1 my-0.5 flex cursor-pointer select-none items-center gap-2 rounded-md px-2 py-1.5 text-sm',
      style: { backgroundColor: hover ? 'rgba(128,128,128,0.12)' : 'transparent', textAlign: 'left', color: 'inherit' },
      children: [
        jsx(Icon, { className: 'h-4 w-4 shrink-0' }),
        jsxs('span', { className: 'flex min-w-0 flex-1 flex-col', children: [
          jsx('span', { children: 'Пул подписок' }),
          jsx('span', { className: 'text-xs text-codex-description', 'aria-live': 'polite',
            style: { color: failed ? 'var(--color-chart-red, #e45757)' : undefined }, children: description }),
        ] }),
        jsx('span', { 'aria-hidden': true, style: {
          flex: 'none', width: 30, height: 18, borderRadius: 10, padding: 2, boxSizing: 'border-box',
          background: autoRoute ? 'var(--color-chart-green, #168764)' : 'rgba(128,128,128,0.58)',
          opacity: pending ? 0.6 : 1,
        }, children: jsx('span', { style: {
          display: 'block', width: 14, height: 14, background: '#fff', borderRadius: '50%',
          transform: autoRoute ? 'translateX(12px)' : 'none', boxShadow: '0 1px 3px #0003',
        } }) }),
      ],
    });
  };
}

export function poolRow({ name, react, jsx, icon }) {
  return `function ${name}(_p){return (${poolSwitch.toString()})(${react},${jsx},${icon})(_p)}`;
}
