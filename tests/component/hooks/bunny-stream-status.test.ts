import Hls, { type ErrorData } from 'hls.js';
import { describe, expect, it, vi } from 'vitest';
import {
  attachBunnyHls,
  isPendingBunnyStream,
} from '@/components/video-page/hooks/bunny-stream-status';

describe('Bunny playlist failures', () => {
  const { LEVEL_EMPTY_ERROR, LEVEL_LOAD_ERROR, MANIFEST_PARSING_ERROR, MANIFEST_LOAD_ERROR } =
    Hls.ErrorDetails;
  function pending(details: ErrorData['details'], code?: number, fatal = true, readyState = 0) {
    const data = {
      details,
      type: Hls.ErrorTypes.NETWORK_ERROR,
      fatal,
      response: { code },
    } as ErrorData;
    return isPendingBunnyStream(data, { readyState } as HTMLVideoElement);
  }
  it.each([undefined, 0, 403, 404, 423, 429, 503])('recognizes startup status %s', (code) => {
    expect(pending(MANIFEST_LOAD_ERROR, code)).toBe(true);
    expect(pending(LEVEL_LOAD_ERROR, code)).toBe(true);
    expect(pending(LEVEL_LOAD_ERROR, code, false)).toBe(false);
    expect(pending(LEVEL_LOAD_ERROR, code, true, 1)).toBe(false);
  });
  it.each([410, 500])('stops for status %s', (code) => {
    expect(pending(MANIFEST_LOAD_ERROR, code)).toBe(false);
    expect(pending(LEVEL_LOAD_ERROR, code)).toBe(false);
  });
  it.each([MANIFEST_PARSING_ERROR, LEVEL_EMPTY_ERROR])(
    'waits for a fatal %s only before metadata',
    (detail) => {
      expect(pending(detail, 200)).toBe(true);
      expect(pending(detail, 200, false)).toBe(false);
      expect(pending(detail, 200, true, 1)).toBe(false);
    }
  );
});

it('keeps the refreshed request on media reattachment', () => {
  const video = document.createElement('video');
  const hls = new Hls();
  try {
    const load = vi.spyOn(hls, 'loadSource').mockImplementation(() => {});
    vi.spyOn(hls, 'media', 'get').mockReturnValue(video);
    vi.spyOn(hls, 'attachMedia').mockImplementation(() => {});
    attachBunnyHls(hls, video, () => 'https://cdn.test/playlist.m3u8');
    hls.emit(Hls.Events.MEDIA_ATTACHED, Hls.Events.MEDIA_ATTACHED, { media: video });
    hls.loadSource('https://cdn.test/playlist.m3u8?retry=2');
    hls.emit(Hls.Events.MEDIA_ATTACHED, Hls.Events.MEDIA_ATTACHED, { media: video });
    expect(load.mock.calls).toEqual([
      ['https://cdn.test/playlist.m3u8'],
      ['https://cdn.test/playlist.m3u8?retry=2'],
    ]);
  } finally {
    hls.destroy();
    vi.restoreAllMocks();
  }
});
