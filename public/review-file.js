// One random worker name per tab-local review. The File is only retained
// in memory while its owner is connected or briefly reconnecting on reload.
let saved;
let expiry;
self.onconnect = ({ ports: [port] }) => {
  port.onmessage = ({ data }) => {
    const { version, owner } = data;
    if (data.action === 'store' && !saved && data.file instanceof File) {
      saved = { version, owner, file: data.file, until: data.until };
      expiry = setTimeout(() => self.close(), Math.min(7200000, data.until - Date.now()));
      return;
    }
    const matches = saved && saved.version === version && saved.owner === owner;
    if (data.action === 'clear' && matches) {
      clearTimeout(expiry);
      saved = undefined;
      self.close();
    } else if (data.action === 'read') {
      port.postMessage(matches && saved.until > Date.now() ? saved.file : null);
    }
  };
};
