import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearReviewTickets, restoreOnReload, shareForReload } from '@/lib/client/review-reload';

describe('reload bridge', () => {
  afterEach(() => {
    clearReviewTickets();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it('keeps file bytes out of storage and never reconnects another user, version or new navigation', () => {
    const create = vi.fn();
    vi.stubGlobal(
      'SharedWorker',
      class {
        constructor() {
          create();
        }
        port = { postMessage: vi.fn(), close: vi.fn() };
      }
    );
    const signal = new AbortController().signal;
    shareForReload('version', 'user', new File(['contents'], 'private.mp4'), Date.now() + 5000);
    const stored = sessionStorage.getItem('openframe:review-reload');
    expect(stored).toContain('version');
    expect(stored).not.toMatch(/private|contents|blob:/);
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] });
    expect(restoreOnReload('wrong', 'user', signal)).toBeUndefined();
    expect(restoreOnReload('version', 'other', signal)).toBeUndefined();
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'navigate' }] });
    expect(restoreOnReload('version', 'user', signal)).toBeUndefined();
    expect(create).toHaveBeenCalledOnce();
    clearReviewTickets();
    expect(sessionStorage.getItem('openframe:review-reload')).toBeNull();
  });
  it('falls back to streaming if the worker never replies', async () => {
    vi.useFakeTimers();
    const closed = vi.fn();
    vi.stubGlobal(
      'SharedWorker',
      class {
        port = { postMessage: vi.fn(), close: closed };
      }
    );
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] });
    sessionStorage.setItem(
      'openframe:review-reload',
      JSON.stringify([
        { version: 'v', owner: 'u', name: crypto.randomUUID(), until: Date.now() + 5000 },
      ])
    );
    const waiting = restoreOnReload('v', 'u', new AbortController().signal);
    expect(waiting).toBeInstanceOf(Promise);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(waiting).resolves.toBeUndefined();
    expect(closed).toHaveBeenCalledOnce();
  });
});
