'use client';

// Persist only a random rendezvous name, never a path, blob URL or file bytes.
const storageKey = 'openframe:review-reload';
type Ticket = { name: string; owner: string; version: string; until: number };
const connections = new Map<string, SharedWorker>();

function tickets(): Ticket[] {
  try {
    const entries: Ticket[] = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    return entries
      .filter(
        (t) => t.until > Date.now() && typeof t.name === 'string' && /^[0-9a-f-]{36}$/.test(t.name)
      )
      .slice(-8);
  } catch {
    return [];
  }
}
function write(entries: Ticket[]) {
  try {
    if (entries.length) sessionStorage.setItem(storageKey, JSON.stringify(entries.slice(-8)));
    else sessionStorage.removeItem(storageKey);
  } catch {
    /* Private browsing can disable session storage. */
  }
}
function open(ticket: Ticket) {
  const worker = new SharedWorker('/review-file.js', {
    name: ticket.name,
    extendedLifetime: true,
  } as WorkerOptions);
  connections.set(ticket.version, worker);
  return worker;
}
export function releaseReview(version: string) {
  const entries = tickets();
  const ticket = entries.find((t) => t.version === version);
  const worker = connections.get(version);
  if (ticket) {
    write(entries.filter((t) => t.version !== version));
    worker?.port.postMessage({ ...ticket, action: 'clear' });
  }
  worker?.port.close();
  connections.delete(version);
}
export function clearReviewTickets() {
  for (const version of connections.keys()) releaseReview(version);
  write([]);
}
export function shareForReload(version: string, owner: string, file: File, until: number) {
  if (typeof SharedWorker === 'undefined' || connections.has(version)) return;
  try {
    const ticket = { name: crypto.randomUUID(), owner, version, until };
    const worker = open(ticket);
    worker.port.postMessage({ ...ticket, action: 'store', file });
    write([...tickets().filter((t) => t.version !== version), ticket]);
  } catch {
    releaseReview(version);
  }
}
export function restoreOnReload(version: string, owner: string, signal: AbortSignal) {
  if (typeof SharedWorker === 'undefined' || signal.aborted) return;
  const ticket = tickets().find((t) => t.version === version && t.owner === owner);
  if (
    !ticket ||
    (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming)?.type !==
      'reload'
  )
    return;
  return new Promise<{ file: File; until: number } | undefined>((resolve) => {
    let worker: SharedWorker;
    const cancel = () => finish();
    const timeout = setTimeout(cancel, 900);
    function finish(file?: File) {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      if (worker) {
        worker.port.onmessage = null;
        worker.onerror = null;
      }
      if (file instanceof File && ticket!.until > Date.now() && !signal.aborted) {
        resolve({ file, until: ticket!.until });
      } else {
        if (connections.get(version) === worker) connections.delete(version);
        worker?.port.close();
        resolve(undefined);
      }
    }
    try {
      worker = open(ticket);
      signal.addEventListener('abort', cancel, { once: true });
      worker.onerror = cancel;
      worker.port.onmessage = ({ data }) => finish(data);
      worker.port.postMessage({ ...ticket, action: 'read' });
    } catch {
      cancel();
    }
  });
}

// Re-selecting a file is local playback only. Compare bounded samples against
// the authorized original so a different cut cannot silently receive comments.
export async function matchesOriginal(file: File, url: string, signal: AbortSignal) {
  const options = { signal, credentials: 'omit', redirect: 'error' } as const;
  const head = await fetch(url, { ...options, method: 'HEAD' });
  if (!head.ok || !file.size || Number(head.headers.get('content-length')) !== file.size)
    return false;
  const length = Math.min(16384, file.size);
  const last = file.size - length;
  const offsets = new Set([0, Math.floor(last / 2), last]);
  const results = await Promise.all(
    [...offsets].map(async (start) => {
      const response = await fetch(url, {
        ...options,
        headers: { Range: `bytes=${start}-${start + length - 1}` },
      });
      if (response.status !== 206 || Number(response.headers.get('content-length')) !== length) {
        await response.body?.cancel();
        return false;
      }
      const [remote, local] = await Promise.all([
        response.arrayBuffer(),
        file.slice(start, start + length).arrayBuffer(),
      ]);
      const bytes = new Uint8Array(local);
      return (
        bytes.length === length &&
        remote.byteLength === length &&
        new Uint8Array(remote).every((value, i) => value === bytes[i])
      );
    })
  );
  return results.every(Boolean);
}
