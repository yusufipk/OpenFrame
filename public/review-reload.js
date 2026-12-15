// Keep this worker on a dedicated, unused scope. Never intercept fetches. Keep a File
// reference only across a short reload, without Cache Storage or IndexedDB.
const transfers = new Map();
self.onmessage = (event) => {
  const { data, ports } = event;
  if (!data || typeof data !== 'object') return;
  const { name, owner, version, until, action, file } = data;
  if (
    typeof name !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(name) ||
    typeof owner !== 'string' ||
    !owner ||
    typeof version !== 'string' ||
    !version
  )
    return;
  const previous = transfers.get(name);
  if (action === 'store') {
    if (previous || !(file instanceof File) || !Number.isFinite(until) || until <= Date.now())
      return;
    const expires = Math.min(until, Date.now() + 15000);
    event.waitUntil(
      new Promise((resolve) => {
        function clear() {
          clearTimeout(timer);
          transfers.delete(name);
          resolve();
        }
        const timer = setTimeout(clear, expires - Date.now());
        transfers.set(name, { file, owner, version, expires, clear });
      })
    );
  } else if (action === 'read' || action === 'clear') {
    const matches = previous && previous.owner === owner && previous.version === version;
    ports[0]?.postMessage(
      matches && action === 'read' && previous.expires > Date.now() ? previous.file : null
    );
    if (matches) previous.clear();
  }
};
