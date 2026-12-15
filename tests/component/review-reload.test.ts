import {
  finishReview,
  updateReview,
  takeUploadDraft,
  takeR2Time,
} from '@/lib/client/upload-review';
import {
  localReviewFile,
  rememberLocalReview,
  clearLocalReviews,
  reconnectLocalReview,
} from '@/lib/client/local-review';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearReviewTickets, restoreOnReload, shareForReload } from '@/lib/client/review-reload';

describe('reload bridge', () => {
  afterEach(() => {
    clearReviewTickets();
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
