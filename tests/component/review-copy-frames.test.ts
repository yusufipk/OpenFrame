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
  let presentedFrames = 0;
  const ack = () =>
    worker.dispatchEvent(new MessageEvent('message', { data: { nextFrame: true } }));
  sendReviewFrames(new File(['file'], 'movie.mov'), worker as unknown as Worker, controller.signal);
  return {
    video,
    worker,
    controller,
    revokeObjectURL,
    url,
    ack,
    emit: (time: number) =>
      frame(0, {
        mediaTime: time,
        presentedFrames: ++presentedFrames,
      } as VideoFrameCallbackMetadata),
  };
}
describe('local playback decoder', () => {
  afterEach(() => {
    vi.useRealTimers();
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
  it('waits for the outstanding write before reporting missing frames at the end', () => {
    const { video, worker, emit, ack } = setup();
    emit(0);
    emit(1.1);
    expect(video.pause).toHaveBeenCalledOnce();
    video.dispatchEvent(new Event('ended'));
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    ack();
    expect(worker.postMessage).toHaveBeenLastCalledWith({ fallback: false, failed: true });
  });
  it('detects a gap in the presentation counter while the encoder is ready', () => {
    const { worker, emit, ack } = setup();
    emit(0);
    emit(0.1);
    ack();
    emit(1.1);
    expect(worker.postMessage).toHaveBeenLastCalledWith({ fallback: false, failed: true });
  });
  it('accepts a sparse still and defers a playback error until its write finishes', () => {
    vi.useFakeTimers();
    const { video, worker, emit, ack } = setup();
    emit(0);
    vi.advanceTimersByTime(20);
    expect(video.pause).not.toHaveBeenCalled();
    ack();
    emit(2);
    expect(worker.postMessage.mock.calls[1][0].frame.timestamp).toBe(2000000);
    video.dispatchEvent(new Event('error'));
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    ack();
    expect(worker.postMessage).toHaveBeenLastCalledWith({ fallback: false, failed: true });
  });
  it('pauses accelerated decoding for a slow encoder and resumes only in a visible tab', () => {
    vi.useFakeTimers();
    const { video, controller, emit, ack } = setup();
    Object.defineProperties(video, { videoWidth: { value: 3840 }, duration: { value: 4320 } });
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.playbackRate).toBe(3);
    emit(0);
    vi.advanceTimersByTime(20);
    expect(video.pause).toHaveBeenCalledOnce();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    ack();
    expect(video.play).toHaveBeenCalledOnce();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(video.play).toHaveBeenCalledTimes(2);
    controller.abort();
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
