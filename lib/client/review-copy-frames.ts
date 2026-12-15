import { localVideoUrl } from '@/lib/client/local-review';

// Some browsers play HEVC in a video element without exposing a HEVC
// VideoDecoder. Use an independent, muted element so review seeks never
// change the frames or timestamps sent to the encoder.
export function sendReviewFrames(file: File, worker: Worker, signal: AbortSignal) {
  const url = localVideoUrl(file);
  if (!url) {
    worker.postMessage({ fallback: true });
    return;
  }
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  let closed = false;
  let callback = 0;
  let busy = false;
  let sent = false;
  let ended = false;
  let interrupted = false;
  let playbackAttempt = 0;
  let pausedForEncoder = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPresented = 0;
  let lastTime = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function close() {
    if (closed) return;
    closed = true;
    playbackAttempt++;
    clearTimeout(stallTimer);
    clearTimeout(timer);
    if (callback) video.cancelVideoFrameCallback(callback);
    document.removeEventListener('visibilitychange', visibility);
    worker.removeEventListener('message', ack);
    signal.removeEventListener('abort', close);
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url!);
  }
  function fail() {
    if (closed) return;
    // Let the worker finish its current write before it cancels the muxer.
    if (busy) {
      interrupted = true;
      pausedForEncoder = true;
      visibility();
      return;
    }
    close();
    worker.postMessage({ fallback: !sent, failed: sent });
  }
  function finish() {
    if (closed || busy) return;
    if (!sent) return fail();
    close();
    worker.postMessage({ end: true });
  }
  function ack(event: MessageEvent) {
    if (!event.data?.nextFrame || closed) return;
    busy = false;
    clearTimeout(stallTimer);
    if (interrupted) fail();
    else if (ended) finish();
    else if (pausedForEncoder) {
      pausedForEncoder = false;
      visibility();
    }
  }
  function visibility() {
    if (closed) return;
    clearTimeout(timer);
    const attempt = ++playbackAttempt;
    if (document.hidden || pausedForEncoder) {
      video.pause();
    } else {
      if (!sent) timer = setTimeout(fail, 8000);
      void video.play().catch(() => {
        if (!document.hidden && attempt === playbackAttempt) fail();
      });
    }
  }
  function next(_: number, info: VideoFrameCallbackMetadata) {
    if (closed || interrupted) return;
    callback = video.requestVideoFrameCallback(next);
    const skipping = busy || document.hidden;
    if (
      sent &&
      info.mediaTime - lastTime > 0.5 &&
      (skipping || info.presentedFrames > lastPresented + 1)
    )
      return fail();
    if (skipping) return;
    lastTime = info.mediaTime;
    lastPresented = info.presentedFrames;
    try {
      const frame = new VideoFrame(video, { timestamp: Math.round(info.mediaTime * 1e6) });
      try {
        worker.postMessage({ frame }, [frame]);
      } finally {
        frame.close();
      }
      clearTimeout(timer);
      busy = sent = true;
      // Do not keep decoding and losing frames while the encoder is blocked.
      stallTimer = setTimeout(
        () => {
          if (!closed && busy && !ended) {
            pausedForEncoder = true;
            visibility();
          }
        },
        40 / Math.max(1, video.playbackRate)
      );
    } catch {
      fail();
    }
  }
  if (signal.aborted) return close();
  signal.addEventListener('abort', close, { once: true });
  worker.addEventListener('message', ack);
  document.addEventListener('visibilitychange', visibility);
  video.onerror = fail;
  video.onloadedmetadata = () => {
    if (!video.videoWidth) return fail();
    // Leave time for the final upload on longer recordings.
    if (Number.isFinite(video.duration))
      video.playbackRate = Math.min(3, Math.max(1, video.duration / (24 * 60)));
  };
  video.onended = () => {
    ended = true;
    finish();
  };

  try {
    callback = video.requestVideoFrameCallback(next);
    video.src = url;
    visibility();
  } catch {
    fail();
  }
}
