import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { rememberLocalReview, forgetLocalReview, localReviewFile } from '@/lib/client/local-review';
import { useVideoPlayer } from '@/components/video-page/hooks/use-video-player';
import type { PlayerAdapter, Version } from '@/components/video-page/types';

type Params = Parameters<typeof useVideoPlayer>[0];

/** Measured from the video element's metadata, so every seek clamps to it. */
const DURATION = 60;
const SPEED_OPTIONS = [0.25, 0.5, 1, 1.5, 2];
/** The timeline the tests drag over: 100px wide, starting at the viewport edge. */
const TIMELINE_LEFT = 0;
const TIMELINE_WIDTH = 100;
/** The hook builds the player inside a 100ms timeout. */
const PLAYER_INIT_DELAY_MS = 100;

type FrameMetadata = { mediaTime: number; presentedFrames: number };
type FrameCallback = (now: number, metadata: FrameMetadata) => void;

/**
 * A stand-in for the HTMLVideoElement the R2 branch of the hook drives. jsdom
 * has no media pipeline at all: it never fires 'play' or 'loadedmetadata', and
 * `duration` is a read-only NaN. This object exposes only the surface the hook
 * touches, and lets a test fire the media events itself so the timing is
 * explicit rather than accidental.
 */
function createVideoStub() {
  const listeners = new Map<string, Set<() => void>>();
  let frameCallback: FrameCallback | null = null;
  let nextFrameCallbackId = 1;

  const video = {
    currentTime: 0,
    duration: DURATION,
    paused: true,
    loop: false,
    muted: false,
    playbackRate: 1,
    seeking: false,
    videoWidth: 1920,
    videoHeight: 1080,
    readyState: 2,
    src: '',
    play: vi.fn(() => {
      video.paused = false;
      return Promise.resolve();
    }),
    pause: vi.fn(() => {
      video.paused = true;
    }),
    canPlayType: () => 'probably',
    load: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: (type: string, handler: () => void) => {
      const forType = listeners.get(type) ?? new Set<() => void>();
      forType.add(handler);
      listeners.set(type, forType);
    },
    removeEventListener: (type: string, handler: () => void) => {
      listeners.get(type)?.delete(handler);
    },
    requestVideoFrameCallback: vi.fn((callback: FrameCallback) => {
      frameCallback = callback;
      return nextFrameCallbackId++;
    }),
    cancelVideoFrameCallback: vi.fn(() => {
      frameCallback = null;
    }),
    /** Deliver a media event to whatever the hook has subscribed. */
    fire: (type: string) => {
      for (const handler of [...(listeners.get(type) ?? [])]) handler();
    },
    /** Deliver one presented-frame sample to the frame-rate tracker. */
    emitFrame: (metadata: FrameMetadata) => {
      const callback = frameCallback;
      frameCallback = null;
      callback?.(0, metadata);
    },
  };

  return video;
}

type VideoStub = ReturnType<typeof createVideoStub>;

function makeVersion(): Version {
  return {
    id: 'ver1',
    versionNumber: 1,
    versionLabel: null,
    providerId: 'r2',
    videoId: 'vid1',
    originalUrl: '/api/upload/video/abc.mp4',
    title: null,
    thumbnailUrl: null,
    // Left unset so the duration under test is the one measured from the
    // element, which is what a real page ends up using.
    duration: null,
    isActive: true,
    _count: { comments: 0 },
  };
}

function makeTimeline(): HTMLDivElement {
  const timeline = document.createElement('div');
  // jsdom does no layout, so every rect is zero unless we supply one.
  timeline.getBoundingClientRect = () =>
    ({ left: TIMELINE_LEFT, width: TIMELINE_WIDTH }) as DOMRect;
  document.body.appendChild(timeline);
  return timeline;
}

function renderPlayer(overrides: Partial<Params> = {}, fireMetadata = true) {
  const video = createVideoStub();
  const timeline = makeTimeline();
  const readout = document.createElement('div');
  const playerRef: { current: PlayerAdapter | null } = { current: null };

  const params: Params = {
    videoId: 'review-video-1',
    reviewOwner: 'user1',
    activeVersion: makeVersion(),
    activeVersionId: 'ver1',
    activeProviderId: 'r2',
    embedUrl: '/api/upload/video/abc.mp4',
    canInitializePlayer: true,
    iframeRef: { current: null },
    videoRef: { current: video as unknown as HTMLVideoElement },
    bunnyViewportRef: { current: null },
    timelineRef: { current: timeline },
    progressRef: { current: document.createElement('div') },
    playheadRef: { current: document.createElement('div') },
    scrubReadoutRef: { current: readout },
    hlsRef: { current: null },
    playerRef,
    formatTime: (seconds: number) => `${Math.floor(seconds)}s`,
    formatBunnyQualityLabel: () => 'auto',
    speedOptions: SPEED_OPTIONS,
    scheduleWatchProgressSaveRef: { current: vi.fn() },
    setViewingAnnotation: vi.fn(),
    toggleCaptionsRef: { current: vi.fn() },
    ...overrides,
  };

  const rendered = renderHook((props: Params) => useVideoPlayer(props), { initialProps: params });

  act(() => {
    vi.advanceTimersByTime(PLAYER_INIT_DELAY_MS);
  });
  // Without metadata the hook has no duration, so nothing would clamp.
  act(() => {
    if (fireMetadata) video.fire('loadedmetadata');
  });

  return { ...rendered, params, video, timeline, readout };
}

/** Put the player into the playing state the way the media element would. */
function startPlayback(video: VideoStub) {
  act(() => {
    video.paused = false;
    video.fire('play');
  });
}

function stopPlayback(video: VideoStub) {
  act(() => {
    video.paused = true;
    video.fire('pause');
  });
}

/**
 * Two presented-frame samples one second apart is what the hook needs to derive
 * a rate; the first sample only establishes a baseline.
 */
function measureFrameRate(video: VideoStub, fps: number) {
  act(() => {
    video.emitFrame({ mediaTime: 0, presentedFrames: 0 });
  });
  act(() => {
    video.emitFrame({ mediaTime: 1, presentedFrames: fps });
  });
}

function pressKey(
  code: string,
  options: { shiftKey?: boolean; ctrlKey?: boolean; repeat?: boolean; target?: EventTarget } = {}
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    code,
    shiftKey: options.shiftKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    repeat: options.repeat ?? false,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    (options.target ?? window).dispatchEvent(event);
  });
  return event;
}

const PRIMARY_POINTER = 1;

function pointerEventAt(clientX: number, button = 0) {
  return { clientX, button, pointerId: PRIMARY_POINTER } as React.PointerEvent<HTMLDivElement>;
}

// jsdom has no PointerEvent constructor; a MouseEvent carries the same clientX,
// the listener matches on the event type, and the pointer id is added by hand.
function windowPointer(
  type: 'pointermove' | 'pointerup' | 'pointercancel',
  clientX = 0,
  pointerId = PRIMARY_POINTER
) {
  const event = new MouseEvent(type, { clientX });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  window.dispatchEvent(event);
}

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers();
  // The hook injects the YouTube iframe API before the first <script> on the
  // page. Next always renders one; jsdom renders none, and the hook would
  // dereference undefined.
  document.head.appendChild(document.createElement('script'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

function bunnyPlaylist(url: string) {
  return new Response(
    url.includes('360p/')
      ? '#EXTM3U\n#EXTINF:2,\nvideo0.ts'
      : '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n360p/video.m3u8'
  );
}

describe('local Bunny upload handoff', () => {
  function openBunny(duration: number | null = 1261) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'HEAD')
          return new Response(null, { headers: { 'content-length': '30000000' } });
        if (url.includes('wait=ready')) return Response.json({ data: { listening: false } });
        return bunnyPlaylist(url);
      })
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    return renderPlayer(
      {
        autoOriginalAllowed: true,
        activeVersion: { ...makeVersion(), providerId: 'bunny', duration },
        activeProviderId: 'bunny',
        embedUrl: 'https://example.org/v/playlist.m3u8',
      },
      false
    );
  }

  it.each(['playing', 'paused', 'interrupted'])(
    'restores the pending original on handoff (%s)',
    async (mode) => {
      const { video, result } = openBunny();
      video.readyState = 0;
      act(() => video.fire('error'));
      video.readyState = 2;
      act(() => video.fire('loadedmetadata'));
      expect(result.current.autoPlaysOriginal).toBe(true);
      video.currentTime = 45;
      if (mode !== 'paused') startPlayback(video);
      if (mode === 'interrupted') {
        video.load.mockImplementation(() => {
          video.paused = true;
          video.currentTime = 0;
          video.readyState = 0;
        });
        act(() => video.fire('error'));
        expect(result.current.isPlaying).toBe(false);
        expect(result.current.isReady).toBe(false);
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(video.src).toContain('/playlist.m3u8');
      expect(result.current.autoPlaysOriginal).toBe(false);
      expect(result.current.isPlaying).toBe(false);
      video.currentTime = 0;
      video.paused = true;
      video.readyState = 2;
      act(() => video.fire('loadedmetadata'));
      expect(video.currentTime).toBe(45);
      expect(video.paused).toBe(mode === 'paused');
    }
  );

  it('cancels a local file check when another tab changes accounts', async () => {
    let checking: AbortSignal | null | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'HEAD') {
          checking = init.signal;
          return new Response(null, { headers: { 'content-length': '6' } });
        }
        if (_url.endsWith('/original')) return new Response('sample', { status: 206 });
        return new Response(null, { status: 404 });
      })
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const { video, result } = renderPlayer(
      {
        autoOriginalAllowed: true,
        activeVersion: { ...makeVersion(), providerId: 'bunny', duration: 1261 },
        activeProviderId: 'bunny',
        embedUrl: 'https://example.org/v/playlist.m3u8',
        bunnySource: {
          getLatestBaseUrl: () => 'https://example.org/v/',
          refresh: vi.fn(),
          getPreviewUrl: () => undefined,
          mayHaveCopy: () => false,
        },
      },
      false
    );
    video.readyState = 0;
    act(() => video.fire('error'));
    const file = new File(['sample'], 'movie.mov');
    const sample = new TextEncoder().encode('sample');
    const read = vi.fn(async () => sample.buffer);
    vi.spyOn(file, 'slice').mockReturnValue(Object.assign(new Blob(), { arrayBuffer: read }));
    const pending = result.current.openLocalFile?.(file);
    expect(checking?.aborted).toBe(false);
    window.dispatchEvent(new StorageEvent('storage', { key: 'openframe:reset-local-reviews' }));
    expect(checking?.aborted).toBe(true);
    await pending;
    expect(read).toHaveBeenCalledOnce();
    expect(localReviewFile('ver1', 'user1')).toBeUndefined();
  });

  it('drops the cached original if the account loses download access', () => {
    rememberLocalReview('ver1', 'user1', new File(['sample'], 'movie.mov'));
    expect(localReviewFile('ver1', 'user1')).toBeDefined();
    renderPlayer(
      {
        autoOriginalAllowed: false,
        activeVersion: { ...makeVersion(), providerId: 'bunny', duration: 1261 },
        activeProviderId: 'bunny',
        embedUrl: 'https://example.org/v/playlist.m3u8',
      },
      false
    );
    expect(localReviewFile('ver1', 'user1')).toBeUndefined();
  });

  it('keeps the playhead across a late copy and restores just the working original after the copy fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 404 }))
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    let copy: string | undefined;
    const refresh = vi.fn(async () => {
      copy = 'https://storage.test/preview.mp4';
      return 'https://example.org/v/';
    });
    const { video, result } = renderPlayer(
      {
        autoOriginalAllowed: true,
        activeVersion: { ...makeVersion(), providerId: 'bunny', duration: 1261 },
        activeProviderId: 'bunny',
        embedUrl: 'https://example.org/v/playlist.m3u8',
        bunnySource: {
          getLatestBaseUrl: () => 'https://example.org/v/',
          mayHaveCopy: () => true,
          getPreviewUrl: () => copy,
          refresh,
        },
      },
      false
    );
    video.readyState = 0;
    act(() => video.fire('error'));
    video.readyState = 2;
    act(() => video.fire('loadedmetadata'));
    video.currentTime = 38;
    expect(video.src).toContain('/original');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(video.src).toBe(copy);
    video.currentTime = 0;
    act(() => video.fire('loadedmetadata'));
    expect(video.currentTime).toBe(38);
    expect(result.current.isReviewCopy).toBe(true);
    act(() => video.fire('error'));
    expect(video.src).toContain('/original');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65000);
    });
    expect(refresh).toHaveBeenCalledOnce();
    expect(video.src).toContain('/original');
  });

  it('keeps an unknown long original attached until a rendition is available', async () => {
    const { video, result } = openBunny(null);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(video.src).toContain('/original');
    video.load.mockClear();
    act(() => video.fire('loadedmetadata'));
    expect(video.load).not.toHaveBeenCalled();
    expect(result.current.autoPlaysOriginal).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(video.src).toContain('/playlist.m3u8');
  });

  it('never retries an audio-only original while the stream is pending', async () => {
    const { video, result } = openBunny(10);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(video.src).toContain('/original');
    video.videoWidth = 0;
    act(() => video.fire('loadedmetadata'));
    video.readyState = 0;
    act(() => video.fire('error'));
    expect(result.current.autoPlaysOriginal).toBe(false);
    expect(video.src).not.toContain('/original');
  });

  it('checks a remembered original before spending bandwidth on a large file', async () => {
    window.localStorage.setItem('openframe:playback-quality', '{"mode":"original"}');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { headers: { 'content-length': '2147483648' } }))
    );
    const { video, result } = renderPlayer({
      autoOriginalAllowed: true,
      activeVersion: { ...makeVersion(), providerId: 'bunny', duration: 120 },
      activeProviderId: 'bunny',
      embedUrl: 'https://example.org/v/playlist.m3u8',
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(video.src).toContain('/v/playlist.m3u8');
    expect(result.current.selectedQualityLevel).toBe(-1);
  });
  it.each([true, false])(
    'uses the original during processing only when allowed=%s',
    async (allowed) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          url.includes('wait=ready')
            ? Response.json({ data: { listening: false } })
            : bunnyPlaylist(String(url))
        )
      );
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const { video, result } = renderPlayer({
        autoOriginalAllowed: allowed,
        activeVersion: { ...makeVersion(), providerId: 'bunny', duration: 1261 },
        activeProviderId: 'bunny',
        embedUrl: 'https://example.org/v/playlist.m3u8',
      });
      video.readyState = 0;
      act(() => video.fire('error'));
      expect(video.src.includes('/original')).toBe(allowed);
      expect(result.current.autoPlaysOriginal).toBe(allowed);
      if (allowed) {
        act(() => video.fire('error'));
        expect(result.current.autoPlaysOriginal).toBe(false);
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(video.src).toContain('/playlist.m3u8?retry=');
      act(() => video.fire('error'));
      expect(video.src).not.toContain('/original');
    }
  );
  it.each([true, false])(
    'keeps the playhead and paused=%s after a ready callback',
    async (paused) => {
      const file = new File(['video'], 'review.mp4');
      rememberLocalReview('ver1', 'user1', file);
      onTestFinished(() => {
        forgetLocalReview('ver1');
        vi.unstubAllGlobals();
      });
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL() {
            return `blob:${window.location.origin}/local-cut`;
          }
          static revokeObjectURL = vi.fn();
        }
      );
      let wake!: (response: Response) => void;
      const waiting = new Promise<Response>((resolve) => {
        wake = resolve;
      });
      let ready = false;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === '/api/versions/ver1/playback?wait=ready') return waiting;
          return ready ? bunnyPlaylist(String(url)) : new Response('', { status: 404 });
        })
      );
      const { video, result } = renderPlayer({
        autoOriginalAllowed: true,
        activeVersion: { ...makeVersion(), providerId: 'bunny' },
        activeProviderId: 'bunny',
        embedUrl: 'https://example.org/v/playlist.m3u8',
      });
      expect(video.src).toBe(`blob:${window.location.origin}/local-cut`);
      expect(result.current.isLocalPreview).toBe(true);
      expect(result.current.autoPlaysOriginal).toBe(false);
      expect(localReviewFile('ver1', 'user1')).toBe(file);
      video.currentTime = 23.75;
      if (!paused) startPlayback(video);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        ready = true;
        wake(Response.json({ data: { ready: true } }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(video.src).toContain('/v/playlist.m3u8');
      expect(result.current.isLocalPreview).toBe(false);
      expect(localReviewFile('ver1', 'user1')).toBe(file);
      video.currentTime = 0;
      video.paused = true;
      video.readyState = 0;
      // A readable master can still point at a missing rendition.
      vi.mocked(fetch).mockImplementation(async (url) =>
        String(url).includes('wait=ready')
          ? Response.json({ data: { listening: false } })
          : bunnyPlaylist(String(url))
      );
      act(() => video.fire('error'));
      expect(video.src).toBe('blob:' + window.location.origin + '/local-cut');
      expect(result.current.isLocalPreview).toBe(true);
      video.readyState = 2;
      act(() => video.fire('loadedmetadata'));
      expect(video.currentTime).toBe(23.75);
      expect(video.paused).toBe(paused);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3999);
      });
      expect(result.current.isLocalPreview).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(video.src).toContain('/v/playlist.m3u8');
      expect(localReviewFile('ver1', 'user1')).toBe(file);
      video.currentTime = 0;
      video.paused = true;
      act(() => video.fire('loadedmetadata'));
      expect(localReviewFile('ver1', 'user1')).toBeUndefined();
      expect(video.currentTime).toBe(23.75);
      expect(video.paused).toBe(paused);
    }
  );
});

describe('useVideoPlayer looping', () => {
  it('restarts an ended YouTube video only while looping is enabled', () => {
    let events: YT.PlayerEvents | undefined;
    const player = {
      seekTo: vi.fn(),
      playVideo: vi.fn(),
      destroy: vi.fn(),
      getDuration: () => 3,
      getCurrentTime: () => 3,
    } as unknown as YT.Player;
    const constructor = vi.fn(function (_element: HTMLElement, options: YT.PlayerOptions) {
      events = options.events;
      return player;
    });
    vi.stubGlobal('YT', {
      Player: constructor,
      PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2 },
    });
    const { params, rerender } = renderPlayer({
      activeProviderId: 'youtube',
      iframeRef: { current: document.createElement('iframe') },
      videoRef: { current: null },
    });
    expect(events?.onStateChange).toBeTypeOf('function');
    const endPlayback = () => act(() => events!.onStateChange!({ data: 0, target: player }));
    endPlayback();
    expect(player.playVideo).not.toHaveBeenCalled();
    pressKey('KeyR');
    endPlayback();
    expect(player.seekTo).toHaveBeenLastCalledWith(0, true);
    expect(player.playVideo).toHaveBeenCalledTimes(1);
    expect(constructor).toHaveBeenCalledTimes(1);
    pressKey('KeyR');
    endPlayback();
    expect(player.playVideo).toHaveBeenCalledTimes(1);
    pressKey('KeyR');
    rerender({ ...params, loopDisabled: true });
    endPlayback();
    expect(player.playVideo).toHaveBeenCalledTimes(1);
  });

  it('toggles native looping with R and restores the preference after remount', () => {
    const first = renderPlayer();
    expect(first.video.loop).toBe(false);
    const key = pressKey('KeyR');
    expect(key.defaultPrevented).toBe(true);
    expect(first.video.loop).toBe(true);
    expect(first.result.current.isLoopEnabled).toBe(true);
    expect(window.localStorage.getItem('openframe:loop:review-video-1')).toBe('true');
    // Toggling loop must not rebuild the player or interrupt the current shot.
    expect(first.video.load).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = renderPlayer();
    expect(second.video.loop).toBe(true);
    act(() => second.result.current.handleLoopToggle());
    expect(second.video.loop).toBe(false);
    second.unmount();
    expect(renderPlayer().video.loop).toBe(false);
  });

  it('keeps the preference across versions and isolates different review videos', () => {
    const { result, video, params, rerender } = renderPlayer();
    pressKey('KeyR');
    rerender({
      ...params,
      activeVersionId: 'ver2',
      activeVersion: { ...makeVersion(), id: 'ver2' },
    });
    expect(result.current.isLoopEnabled).toBe(true);
    expect(video.loop).toBe(true);
    rerender({ ...params, videoId: 'review-video-2' });
    expect(result.current.isLoopEnabled).toBe(false);
    expect(video.loop).toBe(false);
    rerender(params);
    expect(result.current.isLoopEnabled).toBe(true);
    expect(video.loop).toBe(true);
  });

  it('suspends remembered looping while playback is locked without forgetting it', () => {
    const { result, video, params, rerender } = renderPlayer();
    pressKey('KeyR');
    rerender({ ...params, playbackLocked: true });
    expect(video.loop).toBe(false);
    expect(result.current.isLoopEnabled).toBe(false);
    pressKey('KeyR');
    act(() => result.current.handleLoopToggle());
    expect(video.loop).toBe(false);
    expect(window.localStorage.getItem('openframe:loop:review-video-1')).toBe('true');
    rerender(params);
    expect(video.loop).toBe(true);
  });

  it('suspends looping for a Live Review presenter as well as followers', () => {
    const { result, video, params, rerender } = renderPlayer();
    pressKey('KeyR');
    rerender({ ...params, loopDisabled: true, playbackLocked: false });
    expect(video.loop).toBe(false);
    pressKey('KeyR');
    act(() => result.current.handleLoopToggle());
    expect(window.localStorage.getItem('openframe:loop:review-video-1')).toBe('true');
    expect(video.loop).toBe(false);
    rerender(params);
    expect(video.loop).toBe(true);
  });

  it('does not toggle repeatedly when R is held down', () => {
    const { video } = renderPlayer();
    pressKey('KeyR');
    pressKey('KeyR', { repeat: true });
    expect(video.loop).toBe(true);
  });

  it('leaves R to text fields, browser shortcuts and open dialogs', () => {
    const { video } = renderPlayer();
    const input = document.createElement('input');
    document.body.appendChild(input);
    expect(pressKey('KeyR', { target: input }).defaultPrevented).toBe(false);
    expect(pressKey('KeyR', { ctrlKey: true }).defaultPrevented).toBe(false);
    const dialog = document.createElement('div');
    dialog.setAttribute('data-slot', 'dialog-content');
    document.body.appendChild(dialog);
    expect(pressKey('KeyR').defaultPrevented).toBe(false);
    expect(video.loop).toBe(false);
    expect(window.localStorage.getItem('openframe:loop:review-video-1')).toBeNull();
  });

  it('keeps looping usable when browser storage is disabled', () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('Storage disabled');
    });
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('Storage disabled');
    });
    const { video } = renderPlayer();
    pressKey('KeyR');
    expect(video.loop).toBe(true);
    pressKey('KeyR');
    expect(video.loop).toBe(false);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.onYouTubeIframeAPIReady = undefined;
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('useVideoPlayer seeking', () => {
  const annotation = JSON.stringify([
    {
      points: [
        { x: 0.2, y: 0.3 },
        { x: 0.4, y: 0.5 },
      ],
      color: '#007AFF',
      width: 3,
    },
  ]);

  it('keeps a comment preview through its own seek and dismisses it on a later media seek', () => {
    const { result, video, params } = renderPlayer();
    act(() => result.current.handleSeekToTimestamp(12, annotation, { pauseAfterSeek: true }));
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(JSON.parse(annotation));
    act(() => {
      video.fire('seeking');
      video.fire('seeked');
      video.fire('timeupdate');
    });
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(JSON.parse(annotation));
    act(() => {
      video.currentTime = 20;
      video.fire('seeking');
    });
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(null);
  });

  it('pauses an annotated timeline jump even when normal timestamp jumps keep playing', () => {
    const { result, video, params } = renderPlayer();
    startPlayback(video);
    act(() => result.current.handleSeekToTimestamp(12, annotation, { pauseAfterSeek: false }));
    expect(video.paused).toBe(true);
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(JSON.parse(annotation));
  });

  it('dismisses a preview when another seek overtakes the comment seek', () => {
    const { result, video, params } = renderPlayer();
    act(() => result.current.handleSeekToTimestamp(12, annotation, { pauseAfterSeek: true }));
    act(() => {
      video.currentTime = 20;
      video.fire('seeking');
    });
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(null);
  });

  it('dismisses a preview on version change before the next player is ready', () => {
    const { result, params, rerender } = renderPlayer();
    act(() => result.current.handleSeekToTimestamp(12, annotation, { pauseAfterSeek: true }));
    rerender({
      ...params,
      activeVersionId: 'ver2',
      activeProviderId: 'youtube',
      canInitializePlayer: false,
    });
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(null);
  });

  it.each(['Space', 'ArrowLeft', 'ArrowRight', 'KeyJ', 'KeyL'])(
    'dismisses a comment preview for the %s shortcut',
    (key) => {
      const { result, params } = renderPlayer();
      act(() => result.current.handleSeekToTimestamp(12, annotation, { pauseAfterSeek: true }));
      expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(JSON.parse(annotation));
      pressKey(key);
      expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(null);
    }
  );

  it('dismisses a comment preview for the play button and timeline scrubbing', () => {
    const { result, params } = renderPlayer();
    act(() => result.current.handleSeekToTimestamp(12, annotation, { pauseAfterSeek: true }));
    act(() => result.current.handlePlayPause());
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(null);
    act(() => result.current.handleSeekToTimestamp(12, annotation, { pauseAfterSeek: true }));
    act(() => result.current.handleTimelinePointerDown(pointerEventAt(50)));
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(null);
  });

  it('dismisses a preview when native playback resumes, including presenter-driven playback', () => {
    const { video, params } = renderPlayer({ playbackLocked: true });
    // A follower can already have a saved preview open when local controls become locked.
    params.setViewingAnnotation(JSON.parse(annotation));
    startPlayback(video);
    expect(params.setViewingAnnotation).toHaveBeenLastCalledWith(null);
  });

  it('blocks local playback, timestamp seek and speed changes for a follower', () => {
    const { result, video } = renderPlayer({ playbackLocked: true });
    act(() => {
      result.current.handlePlayPause();
      result.current.handleSeekToTimestamp(20);
      result.current.handleSpeedChange(1.5);
    });
    pressKey('Space');
    pressKey('ArrowRight');
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(0);
    expect(video.playbackRate).toBe(1);
    expect(result.current.currentTime).toBe(0);
    pressKey('KeyM');
    expect(video.muted).toBe(true);
  });

  it('takes its duration from the loaded metadata', () => {
    const { result } = renderPlayer();

    expect(result.current.isReady).toBe(true);
    expect(result.current.videoDuration).toBe(DURATION);
  });

  it('associates measured duration with the version that supplied it', () => {
    const { result, rerender, params, video } = renderPlayer();
    expect(result.current.durationVersionId).toBe('ver1');

    rerender({
      ...params,
      activeVersion: { ...makeVersion(), id: 'ver2', videoId: 'vid2' },
      activeVersionId: 'ver2',
      embedUrl: '/api/upload/video/other.mp4',
    });

    expect(result.current.videoDuration).toBe(0);
    act(() => vi.advanceTimersByTime(PLAYER_INIT_DELAY_MS));
    video.duration = 17;
    act(() => video.fire('loadedmetadata'));

    expect(result.current.videoDuration).toBe(17);
    expect(result.current.durationVersionId).toBe('ver2');
  });

  it('clamps a backwards skip at the start of the video', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleSeekToTimestamp(3));
    act(() => result.current.handleSkip(-5));

    expect(result.current.currentTime).toBe(0);
    expect(video.currentTime).toBe(0);
  });

  it('clamps a forwards skip at the end of the video', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleSeekToTimestamp(58));
    act(() => result.current.handleSkip(5));

    expect(result.current.currentTime).toBe(DURATION);
    expect(video.currentTime).toBe(DURATION);
  });

  it('seeks by the requested amount away from the ends', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleSeekToTimestamp(20));
    act(() => result.current.handleSkip(5));
    expect(result.current.currentTime).toBe(25);

    act(() => result.current.handleSkip(-5));
    expect(result.current.currentTime).toBe(20);
    expect(video.currentTime).toBe(20);
  });

  it('leaves a paused video paused after a seek, and a playing one playing', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleSkip(5));
    expect(video.pause).toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();

    startPlayback(video);
    act(() => result.current.handleSkip(5));
    expect(video.play).toHaveBeenCalled();
  });
});

describe('useVideoPlayer frame stepping', () => {
  it('derives the frame rate from presented-frame samples', () => {
    const { result, video } = renderPlayer();
    startPlayback(video);

    expect(result.current.frameStepLabel).toBe('1s');

    measureFrameRate(video, 25);

    expect(result.current.frameStepSeconds).toBe(0.04);
    expect(result.current.frameStepLabel).toBe('1f');
  });

  it('ignores samples taken across a seek', () => {
    // Frames presented either side of a seek come from two different points in
    // the timeline, so their ratio is not a frame rate.
    const { result, video } = renderPlayer();
    startPlayback(video);
    video.seeking = true;

    measureFrameRate(video, 25);

    expect(result.current.frameStepLabel).toBe('1s');
  });

  it('moves exactly one frame per step once a rate is known', () => {
    const { result, video } = renderPlayer();
    startPlayback(video);
    measureFrameRate(video, 25);
    stopPlayback(video);

    act(() => result.current.handleFrameModeToggle());
    act(() => result.current.handleSeekToTimestamp(10));

    // A 5-second skip request collapses to a single 1/25s frame.
    act(() => result.current.handleSkip(5));
    expect(result.current.currentTime).toBeCloseTo(10.04, 10);
    expect(video.currentTime).toBeCloseTo(10.04, 10);

    act(() => result.current.handleSkip(5));
    expect(result.current.currentTime).toBeCloseTo(10.08, 10);

    act(() => result.current.handleSkip(-5));
    expect(result.current.currentTime).toBeCloseTo(10.04, 10);
  });

  it('steps a whole second while no frame rate has been measured', () => {
    const { result } = renderPlayer();

    act(() => result.current.handleFrameModeToggle());
    act(() => result.current.handleSeekToTimestamp(10));
    act(() => result.current.handleSkip(5));

    expect(result.current.frameStepLabel).toBe('1s');
    expect(result.current.currentTime).toBe(11);
  });

  it('skips the full requested amount while frame mode is off', () => {
    const { result, video } = renderPlayer();
    startPlayback(video);
    measureFrameRate(video, 25);

    act(() => result.current.handleSeekToTimestamp(10));
    act(() => result.current.handleSkip(5));

    expect(result.current.isFrameMode).toBe(false);
    expect(result.current.currentTime).toBe(15);
  });
});

describe('useVideoPlayer scrubbing', () => {
  it('cancels a drag when playback control moves to another participant', () => {
    const { result, video, params, rerender } = renderPlayer();
    act(() => result.current.handleTimelinePointerDown(pointerEventAt(10)));
    expect(result.current.isDragging).toBe(true);
    expect(video.currentTime).toBe(6);

    rerender({ ...params, playbackLocked: true });
    expect(result.current.isDragging).toBe(false);
    act(() => {
      windowPointer('pointermove', 90);
      video.currentTime = 2;
      video.fire('timeupdate');
      windowPointer('pointerup');
    });
    expect(result.current.currentTime).toBe(2);
    expect(video.currentTime).toBe(2);
    expect(video.play).not.toHaveBeenCalled();
  });

  it('seeks to the fraction of the duration the pointer landed on', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(TIMELINE_WIDTH / 2)));

    expect(result.current.isDragging).toBe(true);
    expect(result.current.currentTime).toBe(DURATION / 2);
    // The drag previews live, so the element is seeked before release.
    expect(video.currentTime).toBe(DURATION / 2);
  });

  it('clamps a drag dragged off either end of the timeline', () => {
    const { result } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(-500)));
    expect(result.current.currentTime).toBe(0);

    act(() => result.current.handleTimelinePointerMove(pointerEventAt(5000)));
    expect(result.current.currentTime).toBe(DURATION);
  });

  it('tracks the pointer even when it leaves the timeline', () => {
    const { result } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(10)));
    act(() => {
      windowPointer('pointermove', 75);
    });

    expect(result.current.currentTime).toBe(45);
  });

  it('ignores a secondary mouse button on the timeline', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(50, 2)));

    expect(result.current.isDragging).toBe(false);
    expect(result.current.currentTime).toBe(0);
    expect(video.currentTime).toBe(0);
  });

  it('commits a touch drag the browser cancels, at the last position it saw', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(10)));
    act(() => windowPointer('pointermove', 75));
    act(() => windowPointer('pointercancel'));

    expect(result.current.isDragging).toBe(false);
    expect(video.currentTime).toBe(45);
  });

  it('ignores a second finger while one is scrubbing', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(10)));
    act(() => windowPointer('pointermove', 90, 2));
    act(() => windowPointer('pointerup', 90, 2));

    expect(result.current.isDragging).toBe(true);
    expect(result.current.currentTime).toBe(6);

    act(() => windowPointer('pointermove', 75));
    act(() => windowPointer('pointerup'));

    expect(result.current.isDragging).toBe(false);
    expect(video.currentTime).toBe(45);
  });

  it('ignores a second finger moving across the timeline itself', () => {
    const { result } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(10)));
    act(() =>
      result.current.handleTimelinePointerMove({
        clientX: 90,
        pointerId: 2,
      } as React.PointerEvent<HTMLDivElement>)
    );

    expect(result.current.currentTime).toBe(6);
  });

  it('commits the final position to the video element on release', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(10)));
    act(() => result.current.handleTimelinePointerMove(pointerEventAt(90)));
    act(() => result.current.handleTimelinePointerUp());

    expect(result.current.isDragging).toBe(false);
    expect(result.current.currentTime).toBe(54);
    expect(video.currentTime).toBe(54);
  });

  it('freezes playback for the length of the drag and resumes it after', () => {
    const { result, video } = renderPlayer();
    startPlayback(video);
    video.play.mockClear();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(50)));
    expect(video.pause).toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();

    act(() => result.current.handleTimelinePointerUp());
    expect(video.play).toHaveBeenCalled();
  });

  it('leaves a paused video paused after a drag', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(50)));
    act(() => result.current.handleTimelinePointerUp());

    expect(video.play).not.toHaveBeenCalled();
  });

  it('shows the frame number under the cursor while dragging', () => {
    const { result, video, readout } = renderPlayer();
    startPlayback(video);
    measureFrameRate(video, 25);
    stopPlayback(video);

    act(() => result.current.handleTimelinePointerDown(pointerEventAt(TIMELINE_WIDTH / 2)));

    // Halfway through a 60s clip at 25fps is second 30, frame 750.
    expect(readout.textContent).toBe('30s · f750');
    expect(result.current.showScrubReadout).toBe(true);
  });
});

describe('useVideoPlayer cursor idling', () => {
  /** The hook hides the cursor and the overlay after this much stillness. */
  const IDLE_DELAY_MS = 1000;

  it('goes idle when playback starts under a cursor that never moves again', () => {
    const { result, video } = renderPlayer();
    act(() => result.current.handleVideoMouseMove());

    startPlayback(video);
    expect(result.current.cursorIdle).toBe(false);

    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS));
    expect(result.current.cursorIdle).toBe(true);
  });

  it('stays awake through a scrub and idles again once the cursor returns', () => {
    const { result, video } = renderPlayer();
    act(() => result.current.handleVideoMouseMove());
    startPlayback(video);
    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS));
    expect(result.current.cursorIdle).toBe(true);

    // The timeline sits outside the player, so reaching it leaves the player
    // first; the element then reports the pause the scrub asked for and the
    // resume on release.
    act(() => result.current.handleVideoMouseLeave());
    act(() => result.current.handleTimelinePointerDown(pointerEventAt(50)));
    stopPlayback(video);
    act(() => result.current.handleTimelinePointerUp());
    startPlayback(video);
    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS * 5));
    expect(result.current.cursorIdle).toBe(false);

    act(() => result.current.handleVideoMouseMove());
    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS));
    expect(result.current.cursorIdle).toBe(true);
  });

  it('wakes on movement and idles again after the same delay', () => {
    const { result, video } = renderPlayer();
    act(() => result.current.handleVideoMouseMove());
    startPlayback(video);
    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS));

    act(() => result.current.handleVideoMouseMove());
    expect(result.current.cursorIdle).toBe(false);

    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS - 1));
    expect(result.current.cursorIdle).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.cursorIdle).toBe(true);
  });

  it('never idles while paused', () => {
    const { result } = renderPlayer();
    act(() => result.current.handleVideoMouseMove());

    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS * 5));
    expect(result.current.cursorIdle).toBe(false);
  });

  it('stays awake once the cursor has left the player', () => {
    const { result, video } = renderPlayer();
    act(() => result.current.handleVideoMouseMove());
    act(() => result.current.handleVideoMouseLeave());

    startPlayback(video);
    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS * 5));
    expect(result.current.cursorIdle).toBe(false);
  });

  it('stays idle across a pause and play the element emits on its own', () => {
    const { result, video } = renderPlayer();
    act(() => result.current.handleVideoMouseMove());
    startPlayback(video);
    act(() => vi.advanceTimersByTime(IDLE_DELAY_MS));
    expect(result.current.cursorIdle).toBe(true);

    // A rebuffer or a source switch pauses and resumes without any pointer
    // activity, so the cursor must not come back for a second on every stall.
    stopPlayback(video);
    startPlayback(video);
    expect(result.current.cursorIdle).toBe(true);
  });
});

describe('useVideoPlayer keyboard shortcuts', () => {
  it('starts and stops playback on space', () => {
    const { video } = renderPlayer();

    const first = pressKey('Space');
    expect(video.play).toHaveBeenCalledTimes(1);
    // Otherwise the page scrolls under the player.
    expect(first.defaultPrevented).toBe(true);

    startPlayback(video);
    pressKey('Space');
    expect(video.pause).toHaveBeenCalledTimes(1);
  });

  it('treats K the same as space', () => {
    const { video } = renderPlayer();

    pressKey('KeyK');

    expect(video.play).toHaveBeenCalledTimes(1);
  });

  it('skips five seconds with the left and right arrows', () => {
    const { result } = renderPlayer();

    act(() => result.current.handleSeekToTimestamp(20));

    pressKey('ArrowRight');
    expect(result.current.currentTime).toBe(25);

    pressKey('ArrowLeft');
    expect(result.current.currentTime).toBe(20);
  });

  it('jumps ten seconds with J and L, clamped to the media', () => {
    const { result, video } = renderPlayer();

    act(() => result.current.handleSeekToTimestamp(20));

    pressKey('KeyL');
    expect(result.current.currentTime).toBe(30);
    expect(video.currentTime).toBe(30);

    pressKey('KeyJ');
    expect(result.current.currentTime).toBe(20);

    act(() => result.current.handleSeekToTimestamp(5));
    pressKey('KeyJ');
    expect(result.current.currentTime).toBe(0);

    act(() => result.current.handleSeekToTimestamp(55));
    pressKey('KeyL');
    expect(result.current.currentTime).toBe(DURATION);
  });

  it('toggles mute on the element with M', () => {
    const { result, video } = renderPlayer();

    pressKey('KeyM');
    expect(video.muted).toBe(true);
    expect(result.current.isMuted).toBe(true);

    pressKey('KeyM');
    expect(video.muted).toBe(false);
    expect(result.current.isMuted).toBe(false);
  });

  it('steps the speed ladder with the up and down arrows, stopping at the ends', () => {
    const { result, video } = renderPlayer();

    pressKey('ArrowUp');
    expect(result.current.playbackSpeed).toBe(1.5);
    expect(video.playbackRate).toBe(1.5);

    pressKey('ArrowUp');
    expect(result.current.playbackSpeed).toBe(2);

    // 2x is the top of the ladder: the shortcut must not wrap around.
    pressKey('ArrowUp');
    expect(result.current.playbackSpeed).toBe(2);

    pressKey('ArrowDown');
    expect(result.current.playbackSpeed).toBe(1.5);
    expect(video.playbackRate).toBe(1.5);
  });

  it('steps the speed ladder with shifted comma and period', () => {
    const { result } = renderPlayer();

    pressKey('Period', { shiftKey: true });
    expect(result.current.playbackSpeed).toBe(1.5);

    pressKey('Comma', { shiftKey: true });
    expect(result.current.playbackSpeed).toBe(1);
  });

  it('leaves an unshifted comma alone so it can still be typed', () => {
    const { result } = renderPlayer();

    const event = pressKey('Comma');

    expect(result.current.playbackSpeed).toBe(1);
    expect(event.defaultPrevented).toBe(false);
  });

  it('requests fullscreen with F', async () => {
    const { result } = renderPlayer();
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    document.documentElement.requestFullscreen = requestFullscreen;

    pressKey('KeyF');
    await act(async () => {});

    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(result.current.isFullscreenMode).toBe(true);
    // Fullscreen is for watching, so the comments pane gets out of the way.
    expect(result.current.showComments).toBe(false);
  });

  it('toggles subtitles with C, including for a follower in a live review', () => {
    const toggle = vi.fn();
    renderPlayer({ toggleCaptionsRef: { current: toggle }, playbackLocked: true });

    const event = pressKey('KeyC');

    expect(toggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves Ctrl+C to the browser so a selection can still be copied', () => {
    const toggle = vi.fn();
    renderPlayer({ toggleCaptionsRef: { current: toggle } });

    const event = pressKey('KeyC', { ctrlKey: true });

    expect(toggle).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('ignores a shortcut typed into a text field', () => {
    const { result, video } = renderPlayer();
    const input = document.createElement('input');
    document.body.appendChild(input);
    act(() => result.current.handleSeekToTimestamp(20));

    const space = pressKey('Space', { target: input });
    pressKey('ArrowRight', { target: input });

    expect(video.play).not.toHaveBeenCalled();
    expect(result.current.currentTime).toBe(20);
    // Nothing was claimed, so the keystroke still reaches the field.
    expect(space.defaultPrevented).toBe(false);
  });

  it('ignores a shortcut typed into a rich text editor', () => {
    const { video } = renderPlayer();
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    // jsdom does not derive isContentEditable from the attribute.
    Object.defineProperty(editor, 'isContentEditable', { value: true });
    document.body.appendChild(editor);

    pressKey('Space', { target: editor });

    expect(video.play).not.toHaveBeenCalled();
  });

  it('ignores every shortcut while a dialog is open', () => {
    const { result, video } = renderPlayer();
    const dialog = document.createElement('div');
    dialog.setAttribute('data-slot', 'dialog-content');
    document.body.appendChild(dialog);
    act(() => result.current.handleSeekToTimestamp(20));

    pressKey('Space');
    pressKey('ArrowRight');
    pressKey('KeyM');

    expect(video.play).not.toHaveBeenCalled();
    expect(result.current.currentTime).toBe(20);
    expect(video.muted).toBe(false);
  });
});

describe('useVideoPlayer fullscreen', () => {
  it("falls back to the video's native fullscreen where the page cannot go fullscreen", () => {
    // iPhone Safari has no Element.requestFullscreen. The test setup stubs one,
    // so hide it on this element for the duration of the test.
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      value: undefined,
      configurable: true,
    });
    onTestFinished(() => {
      delete (document.documentElement as { requestFullscreen?: unknown }).requestFullscreen;
    });
    const { result, video } = renderPlayer();
    const webkitEnterFullscreen = vi.fn();
    Object.assign(video, { webkitEnterFullscreen });

    act(() => result.current.toggleFullscreen());

    expect(webkitEnterFullscreen).toHaveBeenCalledTimes(1);
    expect(result.current.isFullscreenMode).toBe(false);
  });
});
