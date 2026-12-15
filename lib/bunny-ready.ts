// A notification only wakes a viewer already waiting for this exact video.
// The browser verifies the playlist, including after a missed notification,
// a restart, or delivery to another replica.
type Listener = (ready: boolean) => void;
const shared = globalThis as typeof globalThis & { bunnyListeners?: Map<string, Set<Listener>> };
const listeners = (shared.bunnyListeners ??= new Map<string, Set<Listener>>());

export function webhookConfig() {
  const key = process.env.BUNNY_STREAM_READ_ONLY_KEY?.trim();
  const library =
    process.env.BUNNY_STREAM_LIBRARY_ID?.trim() ||
    process.env.NEXT_PUBLIC_BUNNY_STREAM_LIBRARY_ID?.trim();
  return key && library ? { key, library } : null;
}

export function notifyBunnyReady(id: string) {
  listeners.get(id)?.forEach((wake) => wake(true));
}

export function waitForBunny(id: string, signal: AbortSignal): Promise<boolean> {
  const group = listeners.get(id) ?? new Set<Listener>();
  if (signal.aborted || group.size >= 64 || (!listeners.has(id) && listeners.size >= 512))
    return Promise.resolve(false);
  return new Promise((resolve) => {
    const cancel = () => wake(false);
    const timer = setTimeout(cancel, 25000);
    function wake(ready: boolean) {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      group.delete(wake);
      if (!group.size) listeners.delete(id);
      resolve(ready);
    }
    listeners.set(id, group);
    group.add(wake);
    signal.addEventListener('abort', cancel, { once: true });
  });
}
