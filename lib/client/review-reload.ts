'use client';

import { prepareReload, receiveReload, cancelReload, detachReload } from './review-bridge';

// Persist only a random rendezvous name, never a path, blob URL or file bytes.
const storageKey = 'openframe:review-reload';
type Ticket = { name: string; owner: string; version: string; until: number; bridge?: boolean };
const connections = new Map<string, { worker: SharedWorker; ticket: Ticket }>();

function tickets(): Ticket[] {
  try {
    const entries: Ticket[] = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    return entries
      .filter(
        (t) =>
          typeof t?.version === 'string' &&
          !!t.version &&
          typeof t.owner === 'string' &&
          !!t.owner &&
          Number.isFinite(t.until) &&
          t.until <= Date.now() + 7200000 &&
          t.until > Date.now() &&
          typeof t.name === 'string' &&
          /^[0-9a-f-]{36}$/.test(t.name)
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
    return true;
  } catch {
    return false;
  }
}
function open(ticket: Ticket) {
  let extended = false;
  const worker = new SharedWorker('/review-file.js', {
    name: ticket.name,
    get extendedLifetime() {
      extended = true;
      return true;
    },
  } as WorkerOptions);
  if (!extended && navigator.serviceWorker) ticket.bridge = true;
  connections.get(ticket.version)?.worker.port.close();
  connections.set(ticket.version, { worker, ticket });
  return worker;
}
export function releaseReview(version: string) {
  const entries = tickets();
  const active = connections.get(version);
  const ticket = active?.ticket ?? entries.find((t) => t.version === version);
  detachReload(version);
  if (!ticket) return;
  write(entries.filter((t) => t.version !== version));
  if (ticket.bridge) cancelReload(ticket);
  if (ticket.bridge && !active) return;
  try {
    const worker = active?.worker ?? open(ticket);
    const timer = setTimeout(() => worker.port.close(), 1000);
    const done = () => {
      clearTimeout(timer);
      worker.port.close();
    };
    worker.port.onmessage = done;
    worker.onerror = done;
    worker.port.postMessage({ ...ticket, action: 'clear' });
  } catch {
    /* The worker may already be gone. */
  }
  connections.delete(version);
}
export function clearReviewTickets() {
  const versions = new Set([...connections.keys(), ...tickets().map((t) => t.version)]);
  for (const version of versions) releaseReview(version);
  write([]);
}
export function shareForReload(version: string, owner: string, file: File, until: number) {
  if (typeof SharedWorker === 'undefined' || connections.has(version)) return;
  try {
    const ticket: Ticket = { name: crypto.randomUUID(), owner, version, until };
    if (!write([...tickets().filter((t) => t.version !== version), ticket])) return;
    const worker = open(ticket);
    worker.port.postMessage({ ...ticket, action: 'store', file });
    if (ticket.bridge && write([...tickets().filter((t) => t.version !== version), ticket]))
      prepareReload(ticket, file);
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
  type RestoredFile = { file: File; until: number; isCurrent: () => boolean; detach: () => void };
  if (ticket.bridge) {
    return receiveReload(ticket, signal).then((file): RestoredFile | undefined => {
      const isCurrent = () =>
        tickets().some((t) => t.name === ticket.name && t.owner === owner && t.version === version);
      if (signal.aborted || !isCurrent()) return;
      if (!file || ticket.until <= Date.now()) {
        write(tickets().filter((t) => t.name !== ticket.name));
        return;
      }
      prepareReload(ticket, file);
      return { file, until: ticket.until, isCurrent, detach: () => cancelReload(ticket) };
    });
  }
  return new Promise<RestoredFile | undefined>((resolve) => {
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
        resolve({
          file,
          until: ticket!.until,
          isCurrent: () => connections.get(version)?.worker === worker,
          detach: () => {
            if (connections.get(version)?.worker === worker) connections.delete(version);
            worker.port.close();
          },
        });
      } else {
        if (connections.get(version)?.worker === worker) connections.delete(version);
        if (!signal.aborted) write(tickets().filter((t) => t.name !== ticket!.name));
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
export async function matchesOriginal(
  file: File,
  url: string,
  signal: AbortSignal,
  refresh?: () => Promise<string | null>
) {
  try {
    return await checkSamples(file, url, signal);
  } catch (error) {
    if (error instanceof Error && error.name === 'ExpiredGrant' && !signal.aborted && refresh) {
      const base = await refresh();
      if (base && base + 'original' !== url && !signal.aborted)
        return checkSamples(file, base + 'original', signal);
    }
    throw error;
  }
}
function verificationError(status: number) {
  const error = new Error('Could not verify the original file');
  if (status === 403) error.name = 'ExpiredGrant';
  return error;
}
async function checkSamples(file: File, url: string, signal: AbortSignal) {
  const options = { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' } as const;
  const head = await fetch(url, { ...options, method: 'HEAD' });
  if (!head.ok || !head.headers.get('content-length')) throw verificationError(head.status);
  if (!file.size || Number(head.headers.get('content-length')) !== file.size) return false;
  const length = Math.min(16384, file.size);
  const last = file.size - length;
  const offsets = new Set([0, Math.floor(last / 2), last]);
  const results = await Promise.all(
    [...offsets].map(async (start) => {
      const response = await fetch(url, {
        ...options,
        headers: { Range: `bytes=${start}-${start + length - 1}` },
      });
      const range = response.headers.get('content-range');
      if (
        response.status !== 206 ||
        (response.headers.has('content-length') &&
          Number(response.headers.get('content-length')) !== length) ||
        (range && range !== `bytes ${start}-${start + length - 1}/${file.size}`) ||
        !response.body
      ) {
        await response.body?.cancel();
        throw verificationError(response.status);
      }
      const bytes = new Uint8Array(await file.slice(start, start + length).arrayBuffer());
      const reader = response.body.getReader();
      let offset = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            if (offset !== length) throw verificationError(response.status);
            return true;
          }
          if (offset + value.length > length) throw verificationError(response.status);
          if (value.some((byte, i) => byte !== bytes[offset + i])) return false;
          offset += value.length;
        }
      } finally {
        await reader.cancel();
      }
    })
  );
  return results.every(Boolean);
}
