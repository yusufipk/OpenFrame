import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startReviewPreview } from '@/components/video-page/hooks/review-preview';
import {
  forgetLocalReview,
  localReviewFile,
  localVideoUrl,
  rememberLocalReview,
} from '@/lib/client/local-review';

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
          return `blob:${window.location.origin}/local`;
        }
        static revokeObjectURL = revoke;
      }
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://example.org/360p/video.m3u8')
          return new Response('#EXTM3U\n#EXTINF:2,\nvideo0.ts');
        if (url === manifest)
          return ready
            ? new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n360p/video.m3u8')
            : new Response('', { status: 404 });
        return Response.json({ data: { listening: false, ready } });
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

  function open(versionId: string, originalUrl?: string, previewUrl?: string) {
    const video = document.createElement('video');
    video.load = vi.fn();
    stop = startReviewPreview({
      owner: 'user1',
      video,
      versionId,
      originalUrl,
      previewUrl,
      playlist: () => manifest,
      refresh: vi.fn(),
      onSource,
      onReady,
    });
    return video;
  }

  it('does not open a different account’s local file', () => {
    rememberLocalReview('v1', 'user2', file);
    expect(open('v1').src).toBe('');
    expect(onSource).not.toHaveBeenCalled();
    expect(localReviewFile('v1', 'user2')).toBe(file);
  });
  it('drops the current blob and stops probing on a session reset', async () => {
    rememberLocalReview('v1', 'user1', file);
    const video = open('v1');
    const src = video.src;
    expect(src).toMatch(/^blob:/);
    await vi.advanceTimersByTimeAsync(0);
    const count = vi.mocked(fetch).mock.calls.length;
    window.dispatchEvent(new StorageEvent('storage', { key: 'openframe:reset-local-reviews' }));
    expect(video.hasAttribute('src')).toBe(false);
    expect(onSource).toHaveBeenLastCalledWith(null);
    expect(revoke).toHaveBeenCalledWith(src);
    ready = true;
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetch).toHaveBeenCalledTimes(count);
    expect(onReady).not.toHaveBeenCalled();
  });

  it('discovers an authorized copy completed after the viewer arrived', async () => {
    const video = document.createElement('video');
    video.load = vi.fn();
    const refreshCopy = vi.fn(async () => copy);
    stop = startReviewPreview({
      owner: 'user1',
      video,
      versionId: 'v2',
      originalUrl: source,
      refreshCopy,
      playlist: () => manifest,
      refresh: vi.fn(),
      onSource,
      onReady,
    });
    expect(video.src).toBe(source);
    await vi.advanceTimersByTimeAsync(59999);
    expect(refreshCopy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(video.src).toBe(copy);
    expect(onSource).toHaveBeenLastCalledWith('copy');
    expect(onSource).not.toHaveBeenCalledWith(null);
  });

  it.each([true, false])(
    'does not reload a broken preview on refresh, original allowed %s',
    async (allowed) => {
      const video = document.createElement('video');
      video.load = vi.fn();
      const refreshCopy = vi.fn(async () => copy + '?renewed');
      stop = startReviewPreview({
        owner: 'user1',
        video,
        versionId: 'v2',
        previewUrl: copy,
        originalUrl: allowed ? source : undefined,
        refreshCopy,
        playlist: () => manifest,
        refresh: vi.fn(),
        onSource,
        onReady,
      });
      video.dispatchEvent(new Event('error'));
      await vi.advanceTimersByTimeAsync(125000);
      expect(refreshCopy).not.toHaveBeenCalled();
      expect(video.getAttribute('src')).toBe(allowed ? source : null);
      ready = true;
      await vi.advanceTimersByTimeAsync(8000);
      expect(onReady).toHaveBeenCalledOnce();
    }
  );

  it('ignores a late copy response once HLS is ready', async () => {
    const video = document.createElement('video');
    video.load = vi.fn();
    let resolve!: (url: string) => void;
    const refreshCopy = vi.fn(
      () =>
        new Promise<string>((done) => {
          resolve = done;
        })
    );
    stop = startReviewPreview({
      owner: 'user1',
      video,
      versionId: 'v2',
      originalUrl: source,
      refreshCopy,
      playlist: () => manifest,
      refresh: vi.fn(),
      onSource,
      onReady,
    });
    await vi.advanceTimersByTimeAsync(60000);
    expect(refreshCopy).toHaveBeenCalledOnce();
    ready = true;
    await vi.advanceTimersByTimeAsync(8000);
    expect(onReady).toHaveBeenCalledOnce();
    resolve(copy);
    await vi.advanceTimersByTimeAsync(0);
    expect(onSource).not.toHaveBeenCalledWith('copy');
  });

  const copy = 'https://test.example/preview.mp4';
  const source = 'https://test.example/original';
  it('uses the local file first and opens the smaller copy if the browser rejects the upload', () => {
    rememberLocalReview('v1', 'user1', file);
    const video = open('v1', source, copy);
    expect(video.src).toBe('blob:' + window.location.origin + '/local');
    video.dispatchEvent(new Event('error'));
    expect(video.src).toBe(copy);
    expect(onSource).toHaveBeenLastCalledWith('copy');
    video.dispatchEvent(new Event('error'));
    expect(video.getAttribute('src')).toBeNull();
    expect(revoke).toHaveBeenCalledOnce();
  });
  it.each([true, false])('only falls back to the original with download access %s', (allowed) => {
    const video = open('v2', allowed ? source : undefined, copy);
    expect(video.src).toBe(copy);
    video.dispatchEvent(new Event('error'));
    expect(video.getAttribute('src')).toBe(allowed ? source : null);
    expect(revoke).not.toHaveBeenCalled();
  });
  it('only exposes video blobs with a type selected from a known extension', () => {
    const create = vi.spyOn(URL, 'createObjectURL');
    expect(localVideoUrl(new File(['abc'], 'page.html', { type: 'video/mp4' }))).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(localVideoUrl(new File(['abc'], 'cut.MP4', { type: 'text/html' }))).toBe(
      `blob:${window.location.origin}/local`
    );
    expect(revoke).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'video/mp4', size: 3 }));
  });

  it.each([
    'https://example.org/file',
    'blob:https://example.org/cut',
    `blob:${window.location.origin}/cut#other`,
  ])('rejects an unexpected object URL %s', (url) => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce(url);
    expect(localVideoUrl(file)).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith(url);
  });

  it('does not keep unsupported uploads or delay the stream after rejecting a local URL', async () => {
    rememberLocalReview('v1', 'user1', new File(['video'], 'cut.flv', { type: 'video/x-flv' }));
    expect(localReviewFile('v1', 'user1')).toBeUndefined();
    rememberLocalReview('v1', 'user1', file);
    vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('https://example.org/wrong');
    ready = true;
    open('v1');
    await vi.advanceTimersByTimeAsync(0);
    expect(localReviewFile('v1', 'user1')).toBeUndefined();
    expect(onSource).not.toHaveBeenCalled();
    expect(onReady).toHaveBeenCalledOnce();
  });

  it('backs off when the manifest exists but a rendition failed to load', async () => {
    open('v2');
    ready = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(onReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(onReady).toHaveBeenCalledOnce();
  });

  it('keeps the local source until the first playable rendition and releases the URL', async () => {
    rememberLocalReview('v1', 'user1', file);
    const video = open('v1', 'https://example.org/original');
    expect(onSource).toHaveBeenCalledWith('local');
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe(`blob:${window.location.origin}/local`);
    expect(onReady).not.toHaveBeenCalled();
    ready = true;
    await vi.advanceTimersByTimeAsync(8000);
    expect(onReady).toHaveBeenCalledOnce();
    expect(localReviewFile('v1', 'user1')).toBe(file);
    stop?.();
    expect(revoke).toHaveBeenCalledWith(`blob:${window.location.origin}/local`);
  });

  it('keeps the original while every rendition is empty and never revokes its HTTPS URL', async () => {
    let available = false;
    const original = 'https://example.org/original';
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).includes('wait=ready'))
        return Response.json({ data: { listening: false } });
      if (input === manifest)
        return new Response(
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=880000\n720p/video.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=300000\n360p/video.m3u8'
        );
      return new Response(
        available && String(input).includes('360p/') ? '#EXTM3U\n#EXTINF:2,\nvideo0.ts' : '#EXTM3U'
      );
    });
    const video = open('v2', original);
    await vi.advanceTimersByTimeAsync(4000);
    expect(onSource).toHaveBeenCalledWith('original');
    expect(onReady).not.toHaveBeenCalled();
    expect(video.src).toBe(original);
    available = true;
    await vi.advanceTimersByTimeAsync(8000);
    expect(onReady).toHaveBeenCalledOnce();
    stop?.();
    expect(revoke).not.toHaveBeenCalled();
  });

  it('never probes another video or another origin from a master', async () => {
    vi.mocked(fetch).mockImplementation(async (input) =>
      String(input).includes('wait=ready')
        ? Response.json({ data: { listening: false } })
        : new Response(
            '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n../other/video.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=300000\nhttps://other.test/video.m3u8'
          )
    );
    const video = document.createElement('video');
    stop = startReviewPreview({
      owner: 'user1',
      video,
      versionId: 'v2',
      playlist: () => 'https://example.org/cut/playlist.m3u8',
      refresh: vi.fn(),
      onSource,
      onReady,
    });
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      '/api/versions/v2/playback?wait=ready',
      'https://example.org/cut/playlist.m3u8',
    ]);
    expect(onReady).not.toHaveBeenCalled();
  });

  it('clears an audio-only remote preview without revoking the remote address', () => {
    const video = open('v2', 'https://example.org/original');
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(onSource).toHaveBeenLastCalledWith(null);
    expect(video.getAttribute('src')).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
  });

  it('waits for Bunny when a local cut has no decodable picture', async () => {
    rememberLocalReview('v1', 'user1', file);
    const video = open('v1');
    video.dispatchEvent(new Event('loadedmetadata'));
    await vi.advanceTimersByTimeAsync(0);
    expect(video.getAttribute('src')).toBeNull();
    expect(onSource).toHaveBeenLastCalledWith(null);
    expect(onReady).not.toHaveBeenCalled();
    ready = true;
    await vi.advanceTimersByTimeAsync(8000);
    expect(onReady).toHaveBeenCalledOnce();
    expect(localReviewFile('v1', 'user1')).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith(`blob:${window.location.origin}/local`);
  });

  it('keeps the local cut through an early notification, a stale grant and an empty playlist', async () => {
    const refresh = vi.fn();
    let count = 0;
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (input !== manifest) return Response.json({ data: { ready: true } });
      count++;
      if (count === 1) return new Response('', { status: 403 });
      return new Response('#EXTM3U');
    });
    rememberLocalReview('v1', 'user1', file);
    const video = document.createElement('video');
    video.load = vi.fn();
    stop = startReviewPreview({
      owner: 'user1',
      video,
      versionId: 'v1',
      playlist: () => manifest,
      refresh,
      onSource,
      onReady,
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(refresh).toHaveBeenCalledOnce();
    expect(count).toBe(2);
    expect(onReady).not.toHaveBeenCalled();
    expect(video.src).toBe(`blob:${window.location.origin}/local`);
    video.dispatchEvent(new Event('error'));
    expect(localReviewFile('v1', 'user1')).toBeUndefined();
    expect(revoke).toHaveBeenCalledOnce();
  });

  it('never attaches another version’s file or acts on a late probe after teardown', async () => {
    rememberLocalReview('v1', 'user1', file);
    let finish!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    vi.mocked(fetch).mockImplementation(async (input) =>
      input === manifest ? held : Response.json({ data: { listening: false } })
    );
    const video = open('v2');
    await vi.advanceTimersByTimeAsync(4000);
    expect(fetch).toHaveBeenCalledWith(manifest, expect.anything());
    stop?.();
    finish(new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n360p/video.m3u8'));
    await vi.advanceTimersByTimeAsync(8000);
    expect(onReady).not.toHaveBeenCalled();
    expect(onSource).not.toHaveBeenCalled();
    expect(video.getAttribute('src')).toBeNull();
    expect(localReviewFile('v1', 'user1')).toBe(file);
  });
});
