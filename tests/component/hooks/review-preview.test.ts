import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startReviewPreview } from '@/components/video-page/hooks/review-preview';
import { forgetLocalReview, localReviewFile, rememberLocalReview } from '@/lib/client/local-review';

describe('review preview', () => {
  const revoke = vi.fn();
  const file = new File(['video'], 'cut.mov');
  const manifest = 'https://example.org/playlist.m3u8';
  const onReady = vi.fn();
  const onSource = vi.fn();
  let stop: (() => void) | undefined;
  let ready = false;
  beforeEach(() => {
    vi.useFakeTimers();
    ready = false;
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL() {
          return 'blob:local';
        }
        static revokeObjectURL = revoke;
      }
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === manifest)
          return ready
            ? new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n360p/video.m3u8')
            : new Response('', { status: 404 });
        return Response.json({ data: { available: true, ready } });
      })
    );
  });
  afterEach(() => {
    stop?.();
    forgetLocalReview('v1');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function open(versionId: string) {
    const video = document.createElement('video');
    video.load = vi.fn();
    stop = startReviewPreview({
      video,
      versionId,
      useHlsJs: false,
      playlist: () => manifest,
      refresh: vi.fn(),
      onSource,
      onReady,
    });
    return video;
  }

  it('keeps the local source until the first playable rendition and releases the URL', async () => {
    rememberLocalReview('v1', file);
    const video = open('v1');
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('blob:local');
    expect(onReady).not.toHaveBeenCalled();
    ready = true;
    await vi.advanceTimersByTimeAsync(4000);
    expect(onReady).toHaveBeenCalledOnce();
    expect(localReviewFile('v1')).toBeUndefined();
    stop?.();
    expect(revoke).toHaveBeenCalledWith('blob:local');
  });

  it('uses the server preview if a local cut has no decodable picture', async () => {
    rememberLocalReview('v1', file);
    const video = open('v1');
    video.dispatchEvent(new Event('loadedmetadata'));
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toContain('/api/versions/v1/playback?preview=index.m3u8');
    expect(localReviewFile('v1')).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith('blob:local');
  });

  it('never attaches another version’s file or acts on a late probe after teardown', async () => {
    rememberLocalReview('v1', file);
    ready = true;
    const video = open('v2');
    stop?.();
    await vi.advanceTimersByTimeAsync(8000);
    expect(onReady).not.toHaveBeenCalled();
    expect(onSource).not.toHaveBeenCalled();
    expect(video.getAttribute('src')).toBeNull();
    expect(localReviewFile('v1')).toBe(file);
  });
});
