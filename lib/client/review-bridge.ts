'use client';

type Ticket = { name: string; owner: string; version: string; until: number };
const scope = '/review-reload/';
const transfers = new Map<string, () => void>();
export function detachReload(version: string) {
  transfers.get(version)?.();
  transfers.delete(version);
}

// Firefox ends a SharedWorker as soon as its last document goes away.
// Prepare a narrowly scoped worker, then hand over the File only on pagehide.
export function prepareReload(ticket: Ticket, file: File) {
  if (!navigator.serviceWorker) return;
  const send = () => {
    try {
      registration?.active?.postMessage({ ...ticket, action: 'store', file });
    } catch {
      // A stopped worker simply means the next page will use streaming.
    }
  };
  let registration: ServiceWorkerRegistration | undefined;
  transfers.get(ticket.version)?.();
  transfers.set(ticket.version, () => window.removeEventListener('pagehide', send));
  window.addEventListener('pagehide', send);
  void navigator.serviceWorker
    .register('/review-reload.js', { scope })
    .then((result) => {
      registration = result;
    })
    .catch(() => {});
}

export function cancelReload(ticket: Ticket) {
  detachReload(ticket.version);
  void navigator.serviceWorker
    ?.getRegistration(scope)
    .then((registration) => {
      if (registration?.scope === new URL(scope, location.origin).href)
        registration.active?.postMessage({ ...ticket, action: 'clear' });
    })
    .catch(() => {});
}

export async function receiveReload(ticket: Ticket, signal: AbortSignal) {
  const registration = await navigator.serviceWorker?.getRegistration(scope).catch(() => undefined);
  if (
    signal.aborted ||
    registration?.scope !== new URL(scope, location.origin).href ||
    !registration.active
  )
    return;
  const worker = registration.active;
  return new Promise<File | undefined>((resolve) => {
    const channel = new MessageChannel();
    const abort = () => finish();
    const timeout = setTimeout(abort, 900);
    function finish(file?: File) {
      clearTimeout(timeout);
      channel.port1.close();
      signal.removeEventListener('abort', abort);
      resolve(file instanceof File ? file : undefined);
    }
    signal.addEventListener('abort', abort, { once: true });
    channel.port1.onmessage = ({ data }) => finish(data);
    try {
      worker.postMessage({ ...ticket, action: 'read' }, [channel.port2]);
    } catch {
      finish();
    }
  });
}
