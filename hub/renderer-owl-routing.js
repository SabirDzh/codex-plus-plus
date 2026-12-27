// Owl retires the window on account changes. Focus is only a cancellation
// signal. Explicit pin actions and pool activation may request a login.
(() => {
  if (location.protocol !== 'app:' || location.hostname !== '-') return;
  const api = globalThis.__codexpp;
  if (!api?.owl || globalThis.__cxpOwlRouting) return;
  globalThis.__cxpOwlRouting = true;
  let timer, restoring = true;
  const focused = () => document.visibilityState === 'visible' && document.hasFocus();
  const current = () => globalThis.__cxpActiveThreadId;
  function prepare(thread, attempt = 0) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (!focused() || restoring || current() !== thread) return;
      try {
        if (thread) {
          // Unowned, remote and external chats must not trigger a global login.
          if (!api.routingView()?.threadOwner?.[thread]) return;
        } else if (!['/', '/work', '/work/'].includes(globalThis.__cxpNavigation?.pathname)) {
          return;
        }
        const result = await api.owl('activate-thread', thread);
        if ((result?.busy || result?.pending) && current() === thread && attempt < 30)
          prepare(thread, attempt + 1);
      } catch {
        // A replaced window can lose its IPC reply. Never resubmit the message.
      }
    }, attempt ? 1000 : 0);
  }
  function changed() {
    const thread = current();
    if (thread === undefined || restoring) return;
    clearTimeout(timer);
    if (focused()) api.owl('focus-thread', thread).catch(() => {});
    // Pinning is deliberately separate from global profile selection.
    const pin = globalThis.__cxpPinThread;
    if (pin && !pin.preparesAccount) {
      globalThis.__cxpPinThread = async (id, account) => {
        const view = await pin(id, account);
        if (view && id === current()) prepare(id);
        return view;
      };
      globalThis.__cxpPinThread.preparesAccount = true;
    }
  }
  async function restore() {
    if (!restoring || !focused() || current() === undefined || !globalThis.__cxpNavigation) return;
    restoring = false;
    const before = current();
    const id = await api.owl('resume-thread').catch(() => null);
    if (id && focused() && before === current() && id !== before) {
      globalThis.__cxpNavigation.navigateToLocalConversation(id);
      return;
    }
    changed();
  }
  function sync() {
    if (restoring) void restore();
    else changed();
  }
  globalThis.addEventListener('cxp-current-thread', sync);
  globalThis.addEventListener('cxp-pool-changed', () => {
    clearTimeout(timer);
    if (api.routingView()?.autoRoute && current() === null) prepare(null);
  });
  globalThis.addEventListener('focus', sync);
  // Don't replace the window while the user is already composing a message.
  globalThis.addEventListener('beforeinput', () => clearTimeout(timer), true);
  // The host can inject this script before the router has mounted.
  let attempts = 0;
  function mount() {
    if (!restoring) return;
    void restore();
    if (restoring && ++attempts < 120) setTimeout(mount, 250);
  }
  mount();
})();
