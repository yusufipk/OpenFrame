import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendReviewFrames } from '@/lib/client/review-copy-frames';

function setup() {
  const video = document.createElement('video');
  const url = 'blob:' + window.location.origin + '/movie';
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', { createObjectURL: () => url, revokeObjectURL });
  vi.stubGlobal(
    'VideoFrame',
    class {
      timestamp: number;
      constructor(_: HTMLVideoElement, options: VideoFrameInit) {
        this.timestamp = options.timestamp!;
      }
      close = vi.fn();
    }
  );
  vi.spyOn(document, 'createElement').mockReturnValue(video);
  const worker = Object.assign(new EventTarget(), { postMessage: vi.fn() });
  const controller = new AbortController();
  let frame: VideoFrameRequestCallback;
  video.requestVideoFrameCallback = (fn) => {
    frame = fn;
    return 1;
  };
  video.cancelVideoFrameCallback = vi.fn();
  video.play = vi.fn(async () => {});
  video.pause = vi.fn();
  video.load = vi.fn();
  sendReviewFrames(new File(['file'], 'movie.mov'), worker as unknown as Worker, controller.signal);
  return {
    video,
    worker,
    controller,
    revokeObjectURL,
    url,
    emit: (time: number) => frame(0, { mediaTime: time } as VideoFrameCallbackMetadata),
  };
}
describe('local playback decoder', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('transfers media timestamps and waits for the final frame before closing', () => {
    const { video, worker, emit, url, revokeObjectURL } = setup();
    expect(video.src).toBe(url);
    expect(video.muted).toBe(true);
    Object.defineProperty(video, 'videoWidth', { value: 3840 });
    video.dispatchEvent(new Event('loadedmetadata'));
    emit(0.25);
    emit(0.28);
    expect(worker.postMessage).toHaveBeenCalledWith(
      { frame: expect.objectContaining({ timestamp: 250000 }) },
      [worker.postMessage.mock.calls[0][0].frame]
    );
    expect(worker.postMessage.mock.calls[0][0].frame.close).toHaveBeenCalledOnce();
    worker.dispatchEvent(new MessageEvent('message', { data: { percent: 20 } }));
    video.dispatchEvent(new Event('ended'));
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    worker.dispatchEvent(new MessageEvent('message', { data: { nextFrame: true } }));
    expect(worker.postMessage).toHaveBeenLastCalledWith({ end: true });
    expect(revokeObjectURL).toHaveBeenCalledWith(url);
  });
  it('switches to software decoding for an audio-only HEVC element', () => {
    const { video, worker, controller, revokeObjectURL } = setup();
    video.dispatchEvent(new Event('loadedmetadata'));
    controller.abort();
    expect(worker.postMessage).toHaveBeenCalledWith({ fallback: true, failed: false });
    expect(revokeObjectURL).toHaveBeenCalledOnce();
  });
  it('releases the detached player on cancel without starting the fallback', () => {
    const { video, worker, controller, revokeObjectURL } = setup();
    controller.abort();
    video.dispatchEvent(new Event('error'));
    expect(revokeObjectURL).toHaveBeenCalledOnce();
    expect(worker.postMessage).not.toHaveBeenCalled();
  });
});
