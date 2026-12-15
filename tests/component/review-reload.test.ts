import {
  finishReview,
  updateReview,
  takeUploadDraft,
  takeR2Time,
} from '@/lib/client/upload-review';
import {
  localReviewFile,
  takeUploadTime,
  rememberLocalReview,
  clearLocalReviews,
  reconnectLocalReview,
} from '@/lib/client/local-review';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearReviewTickets, restoreOnReload, shareForReload } from '@/lib/client/review-reload';

describe('reload bridge', () => {
  afterEach(() => {
    clearLocalReviews();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it('returns private draft and position only to the uploader and clears both at logout', () => {
    const file = new File(['clip'], 'cut.mp4');
    const save = () => {
      updateReview(file, { draft: 'unsent', time: 14 });
      finishReview(file, true, { id: 'v', uploadedById: 'owner' }, true);
    };
    save();
    for (const other of ['', 'other']) {
      expect(takeUploadDraft('v', other)).toBeUndefined();
      expect(takeR2Time('v', other)).toBeUndefined();
    }
    expect(takeUploadDraft('v', 'owner')).toBe('unsent');
    expect(takeR2Time('v', 'owner')).toBe(14);
    expect(takeR2Time('v', 'owner')).toBeUndefined();
    expect(takeUploadDraft('v', 'owner')).toBeUndefined();
    save();
    clearLocalReviews();
    expect(takeUploadDraft('v', 'owner')).toBeUndefined();
    expect(takeR2Time('v', 'owner')).toBeUndefined();
  });
  it('does not read or rebind an upload from a different account', () => {
    const file = new File(['clip'], 'cut.mov');
    rememberLocalReview('v', 'u1', file);
    expect(localReviewFile('v', 'u1')).toBe(file);
    expect(localReviewFile('v', null)).toBeUndefined();
    expect(localReviewFile('v', 'u2')).toBeUndefined();
    reconnectLocalReview('v', 'u2', new AbortController().signal);
    expect(localReviewFile('v', 'u2')).toBeUndefined();
    expect(localReviewFile('v', 'u1')).toBeUndefined();
    rememberLocalReview('v', 'u1', file);
    window.dispatchEvent(new StorageEvent('storage', { key: 'another-setting' }));
    expect(localReviewFile('v', 'u1')).toBe(file);
    window.dispatchEvent(new StorageEvent('storage', { key: 'openframe:reset-local-reviews' }));
    expect(localReviewFile('v', 'u1')).toBeUndefined();
    clearLocalReviews();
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
  it('invalidates files after sleep before a delayed timer can run', () => {
    vi.useFakeTimers();
    const worker = vi.fn();
    vi.stubGlobal('SharedWorker', worker);
    const file = new File(['movie'], 'clip.mp4');
    for (const version of ['v', 'position', 'restore'])
      rememberLocalReview(version, 'owner', file, 15);
    vi.setSystemTime(Date.now() + 7200001);
    expect(localReviewFile('v', 'owner')).toBeUndefined();
    expect(takeUploadTime('position', 'owner')).toBe(0);
    reconnectLocalReview('restore', 'owner', new AbortController().signal);
    expect(worker).not.toHaveBeenCalled();
  });
  it('broadcasts resets even when secure-context randomUUID is unavailable', () => {
    const key = 'openframe:reset-local-reviews';
    localStorage.removeItem(key);
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    clearLocalReviews();
    const first = localStorage.getItem(key);
    expect(first).toBeTruthy();
    clearLocalReviews();
    expect(localStorage.getItem(key)).not.toBe(first);
  });
  it.each([true, false])(
    'closes the reconnected port after clear acknowledgement or timeout (reply %s)',
    async (reply) => {
      vi.useFakeTimers();
      vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] });
      const file = new File(['movie'], 'clip.mp4');
      const port = {
        postMessage: vi.fn(),
        close: vi.fn(),
        onmessage: null as null | ((message: MessageEvent) => void),
      };
      const ports: (typeof port)[] = [];
      vi.stubGlobal(
        'SharedWorker',
        class {
          port = { ...port };
          constructor() {
            ports.push(this.port);
          }
        }
      );
      const until = Date.now() + 5000;
      shareForReload('v', 'u', file, until);
      expect(port.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'store', version: 'v', owner: 'u', file })
      );
      const restoring = restoreOnReload('v', 'u', new AbortController().signal);
      expect(port.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'read', version: 'v', owner: 'u' })
      );
      ports[1].onmessage?.(new MessageEvent('message', { data: file }));
      expect((await restoring)?.file).toBe(file);
      port.close.mockClear();
      clearReviewTickets();
      expect(port.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'clear', version: 'v', owner: 'u' })
      );
      expect(port.close).not.toHaveBeenCalled();
      if (reply) ports[1].onmessage?.(new MessageEvent('message', { data: null }));
      else vi.advanceTimersByTime(1000);
      expect(port.close).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1000);
      expect(port.close).toHaveBeenCalledOnce();
    }
  );
  it('does not restore a worker reply queued just before a session reset', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] });
    const port = {
      postMessage: vi.fn(),
      close: vi.fn(),
      onmessage: null as null | ((event: MessageEvent) => void),
    };
    vi.stubGlobal(
      'SharedWorker',
      class {
        port = port;
      }
    );
    const file = new File(['movie'], 'cut.mov');
    shareForReload('v', 'owner', file, Date.now() + 5000);
    const pending = reconnectLocalReview('v', 'owner', new AbortController().signal);
    expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'read' }));
    port.onmessage?.(new MessageEvent('message', { data: file }));
    clearLocalReviews();
    await pending;
    expect(localReviewFile('v', 'owner')).toBeUndefined();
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
