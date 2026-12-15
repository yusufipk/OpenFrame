import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offerReviewCopy, readCopyOffer } from '@/lib/client/review-copy';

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
    workers[0].onmessage?.({ data: { blob: new Blob(['abc']) } });
    await job?.finish();
    expect(fetch).not.toHaveBeenCalled();
    expect(readCopyOffer(file)).toBeUndefined();
  });
});
