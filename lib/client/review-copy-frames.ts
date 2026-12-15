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
  let timer: ReturnType<typeof setTimeout> | undefined;

  function close() {
    if (closed) return;
    closed = true;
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
    if (ended) finish();
  }
  function visibility() {
    if (closed) return;
    clearTimeout(timer);
    if (document.hidden) {
      video.pause();
    } else {
      if (!sent) timer = setTimeout(fail, 8000);
      void video.play().catch(() => {
        if (!document.hidden) fail();
      });
    }
  }
  function next(_: number, info: VideoFrameCallbackMetadata) {
    if (closed) return;
    callback = video.requestVideoFrameCallback(next);
    if (busy || document.hidden) return;
    try {
      const frame = new VideoFrame(video, { timestamp: Math.round(info.mediaTime * 1e6) });
      try {
        worker.postMessage({ frame }, [frame]);
      } finally {
        frame.close();
      }
      clearTimeout(timer);
      busy = sent = true;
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
    if (!video.videoWidth) fail();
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
