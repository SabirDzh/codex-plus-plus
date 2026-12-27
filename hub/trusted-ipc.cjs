'use strict';
function trusted(event) {
  const frame = event?.senderFrame;
  return !!frame && frame === event.sender?.mainFrame &&
    typeof frame.url === 'string' && frame.url.startsWith('app://-/');
}

function restrict(ipc) {
  return {
    handle(name, handler) {
      ipc.handle(name, async (event, ...args) => {
        if (!trusted(event)) throw Error('Unexpected origin');
        return handler(event, ...args);
      });
    },
    on(name, handler) {
      ipc.on(name, (event, ...args) => {
        if (!trusted(event)) { event.returnValue = null; return; }
        handler(event, ...args);
      });
    },
  };
}
module.exports = { trusted, restrict };
