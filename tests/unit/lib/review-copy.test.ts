import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offerReviewCopy, readCopyOffer } from '@/lib/client/review-copy';

import { sendReviewFrames } from '@/lib/client/review-copy-frames';
import { unloadGuardCount } from '@/lib/client/unload-guard';
vi.mock('@/lib/client/review-copy-frames', () => ({ sendReviewFrames: vi.fn() }));
import { reviewBitrate } from '@/lib/review-copy';
it('fits an hour in the output budget without starving short clips', () => {
  expect(reviewBitrate(1261)).toBe(2400000);
  expect(reviewBitrate(3600)).toBeGreaterThan(1000000);
  expect(((reviewBitrate(3600) + 192000) * 3600) / 8).toBeLessThan(768 * 1024 * 1024);
  expect(reviewBitrate(12 * 3600)).toBe(0);
});
const grant = { projectId: 'p', videoId: 'v', uploadToken: 'test', reviewCopyAvailable: true };
const postMessage = vi.fn();
const terminate = vi.fn();
class WorkerStub {
  postMessage = postMessage;
  terminate = terminate;
  onmessage?: (event: { data: unknown }) => void;
  constructor() {
    workers.push(this);
  }
}
const workers: WorkerStub[] = [];
describe('720p opt-in', () => {
  beforeEach(() => {
    workers.length = 0;
    vi.stubGlobal('VideoEncoder', class {});
    vi.stubGlobal('VideoDecoder', class {});
    vi.stubGlobal('Worker', WorkerStub);
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  it.each([5000000000, 6999999999, 7000000000])('skips %i bytes', (size) => {
    const file = { size } as File;
    expect(offerReviewCopy(file, grant)).toBeUndefined();
    expect(readCopyOffer(file)).toBeUndefined();
  });
  it('respects the account preference for a large file', () => {
    const file = { size: 8000000000 } as File;
    expect(offerReviewCopy(file, { ...grant, reviewCopyAvailable: false })).toBeUndefined();
    expect(readCopyOffer(file)).toBeUndefined();
  });
  it('saves immediately and finishes an opted-in preview in the same tab', async () => {
    const file = { size: 8000000000 } as File;
    const job = offerReviewCopy(file, grant)!;
    readCopyOffer(file)?.action?.();
    expect(job.finish()).toBeUndefined();
    expect(job.requested()).toBe(true);
    expect(terminate).not.toHaveBeenCalled();
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ data: { presignedPutUrl: 'https://storage.test/put' } })
      )
      .mockResolvedValueOnce(new Response());
    const blob = new Blob(['fixture']);
    workers[0].onmessage?.({ data: { blob } });
    await vi.waitFor(() => expect(readCopyOffer(file)?.status).toBe('done'));
    expect(fetch).toHaveBeenCalledWith(
      'https://storage.test/put',
      expect.objectContaining({
        body: blob,
        credentials: 'omit',
        redirect: 'error',
        headers: { 'content-type': 'video/mp4', 'if-none-match': '*' },
      })
    );
  });
  it('keeps a slow preview running after 20 seconds and reports a real timeout', () => {
    vi.useFakeTimers();
    const file = { size: 8000000000 } as File;
    const job = offerReviewCopy(file, grant)!;
    readCopyOffer(file)?.action?.();
    workers[0].onmessage?.({ data: { nextFrame: true } });
    vi.advanceTimersByTime(21000);
    workers[0].onmessage?.({ data: { percent: 0.3 } });
    expect(readCopyOffer(file)?.label).toContain('0.3%');
    expect(job.requested()).toBe(true);
    vi.advanceTimersByTime(30 * 60000 - 21000);
    expect(readCopyOffer(file)?.label).toContain('timed out');
    expect(job.requested()).toBe(false);
    expect(terminate).toHaveBeenCalledOnce();
  });
  it('stops the native decoder on software recovery but keeps the unload guard until cancellation', () => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    const file = { size: 8000000000 } as File;
    const job = offerReviewCopy(file, grant)!;
    readCopyOffer(file)?.action?.();
    try {
      workers[0].onmessage?.({ data: { readFrames: true } });
      const signal = vi.mocked(sendReviewFrames).mock.calls[0][2];
      expect(signal.aborted).toBe(false);
      job.finish();
      workers[0].onmessage?.({ data: { software: true } });
      expect(signal.aborted).toBe(true);
      expect(unloadGuardCount()).toBe(1);
      workers[0].onmessage?.({ data: { percent: 3 } });
      expect(readCopyOffer(file)?.label).toBe('Creating 720p preview · 3%');
    } finally {
      job.cancel();
    }
    expect(unloadGuardCount()).toBe(0);
  });
  it('distinguishes a rejected preview upload from an encoding failure', async () => {
    const file = { size: 8000000000 } as File;
    offerReviewCopy(file, grant);
    readCopyOffer(file)?.action?.();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 409 }));
    workers[0].onmessage?.({ data: { blob: new Blob(['copy']) } });
    await vi.waitFor(() => expect(readCopyOffer(file)?.label).toContain('Could not upload'));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(readCopyOffer(file)?.localCopy?.name).toBe('preview.mp4');
  });
  it('starts only on consent, stops on cancel and ignores a late result', async () => {
    const file = { size: 7000000001 } as File;
    const job = offerReviewCopy(file, grant);
    expect(readCopyOffer(file)?.status).toBe('offer');
    expect(workers).toHaveLength(0);
    readCopyOffer(file)?.action?.();
    expect(postMessage).toHaveBeenCalledWith(file);
    expect(readCopyOffer(file)?.status).toBe('working');
    readCopyOffer(file)?.action?.();
    expect(terminate).toHaveBeenCalledOnce();
    expect(job?.requested()).toBe(false);
    workers[0].onmessage?.({ data: { blob: new Blob(['abc']) } });
    await job?.finish();
    expect(fetch).not.toHaveBeenCalled();
    expect(readCopyOffer(file)).toBeUndefined();
  });
});
