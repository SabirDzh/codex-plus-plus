'use strict';

// The profile menu itself stays short: the account rows are replaced by one
// "Аккаунты" field and the original account cards are shown in a two-column
// flyout to the right on hover. Injected into the renderer on every page load
// so it also survives account switches that recreate the web contents.
const fs = require('node:fs');
const path = require('node:path');
const SCRIPT = ['renderer-owl-routing.js', 'renderer-paused-turn.js', 'renderer-accounts-submenu.js']
  .map(name => fs.readFileSync(path.join(__dirname, name), 'utf8')).join('\n;');

function pauseChanged(electron) {
  for (const contents of electron.webContents?.getAllWebContents() ?? []) {
    if (!contents.isDestroyed() && contents.getURL().startsWith('app://-/'))
      contents.executeJavaScript("globalThis.dispatchEvent(new Event('cxp-pause-changed'))").catch(() => {});
  }
}

function install(electron) {
  const { app, webContents } = electron;
  if (!app || !webContents) return;
  const inject = (contents) => {
    if (!contents || typeof contents.executeJavaScript !== 'function' || contents.isDestroyed()) return;
    const type = typeof contents.getType === 'function' ? contents.getType() : '';
    if (type === 'backgroundPage' || type === 'devtools' || type === 'remote') return;
    const apply = () => {
      if (!contents.isDestroyed() && contents.getURL().startsWith('app://-/'))
        contents.executeJavaScript(SCRIPT, true).catch(() => {});
    };
    contents.on('did-finish-load', apply);
    if (!contents.isLoading()) apply();
  };
  app.on('web-contents-created', (_event, contents) => inject(contents));
  const existing = () => webContents.getAllWebContents().forEach(inject);
  if (app.isReady()) existing();
  else app.whenReady().then(existing);
}

module.exports = { install, pauseChanged };
