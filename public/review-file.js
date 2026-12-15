// One random worker name per tab-local review. The File is only retained
// in memory while its owner is connected or briefly reconnecting on reload.
let saved;
let expiry;
self.onconnect = ({ ports: [port] }) => {
  port.onmessage = ({ data }) => {
    if (!data || typeof data !== 'object') return;
    const { version, owner } = data;
    if (typeof version !== 'string' || !version || typeof owner !== 'string' || !owner) return;
    if (data.action === 'store' && !saved && data.file instanceof File) {
      if (!Number.isFinite(data.until) || data.until <= Date.now()) return;
      saved = {
        version,
        owner,
        file: data.file,
        until: Math.min(data.until, Date.now() + 7200000),
      };
      expiry = setTimeout(() => self.close(), saved.until - Date.now());
      return;
    }
    const matches = saved && saved.version === version && saved.owner === owner;
    if (!saved || saved.until <= Date.now() || (data.action === 'clear' && matches)) {
      port.postMessage(null);
      clearTimeout(expiry);
      saved = undefined;
      self.close();
    } else if (data.action === 'read') {
      port.postMessage(matches && saved.until > Date.now() ? saved.file : null);
    }
  };
};
