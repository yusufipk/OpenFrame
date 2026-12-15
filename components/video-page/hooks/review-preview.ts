import { forgetLocalReview, localReviewFile, localVideoUrl } from '@/lib/client/local-review';
import { versionPlaybackEndpoint } from './use-bunny-playback-source';
import { parseMasterPlaylistLevels } from './quality-preference';

export function startReviewPreview({
  video,
  versionId,
  retrying = false,
  playlist,
  refresh,
  originalUrl,
  onSource,
  onReady,
}: {
  video: HTMLVideoElement;
  versionId: string;
  retrying?: boolean;
  playlist: () => string;
  refresh: () => void;
  originalUrl?: string;
  onSource: (source: 'local' | 'original' | null) => void;
  onReady: () => void;
}) {
  const file = localReviewFile(versionId);
  const blob = file && localVideoUrl(file);
  let url = file ? blob : originalUrl;
  if (file && !url) forgetLocalReview(versionId);
  let timer: ReturnType<typeof setTimeout>;
  let notificationTimer: ReturnType<typeof setTimeout>;
  let checking = false;
  let checkAgain = false;
  const controller = new AbortController();
  const { signal } = controller;

  function release() {
    if (url && blob) URL.revokeObjectURL(blob);
    url = undefined;
  }

  function failed() {
    if (!url) return;
    if (blob) forgetLocalReview(versionId);
    release();
    video.removeAttribute('src');
    video.load();
    onSource(null);
  }

  function checkPicture() {
    if (!video.videoWidth || !video.videoHeight) failed();
  }

  // Never detach a working preview on a notification alone. A CDN edge
  // can still return a cached 404 after the first resolution finishes.
  async function probe() {
    if (signal.aborted) return;
    clearTimeout(timer);
    if (checking) {
      checkAgain = true;
      return;
    }
    checking = true;
    const available = await fetch(playlist(), {
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    })
      .then(async (response) => {
        if (response.status === 403 && !signal.aborted) refresh();
        return response.ok && parseMasterPlaylistLevels(await response.text()).length > 0;
      })
      .catch(() => false);
    checking = false;
    if (signal.aborted) return;
    if (available) {
      controller.abort();
      clearTimeout(notificationTimer);
      onReady();
      return;
    }
    timer = setTimeout(probe, checkAgain ? 0 : 8000);
    checkAgain = false;
  }

  async function waitForNotification() {
    const response = await fetch(versionPlaybackEndpoint(versionId) + '?wait=ready', {
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    })
      .then(async (res) => (res.ok ? (await res.json()).data : null))
      .catch(() => null);
    if (signal.aborted) return;
    if (response?.ready) void probe();
    else if (response?.listening) notificationTimer = setTimeout(waitForNotification, 2000);
  }

  video.addEventListener('loadedmetadata', checkPicture);
  video.addEventListener('error', failed);
  if (url) {
    onSource(blob ? 'local' : 'original');
    video.src = url;
    video.load();
  }
  if (file && !retrying) void probe();
  else {
    // A readable master can still point at a missing rendition. Throttle
    // reattachment even when the next playlist request would succeed.
    timer = setTimeout(probe, 4000);
  }
  void waitForNotification();

  return () => {
    controller.abort();
    clearTimeout(timer);
    clearTimeout(notificationTimer);
    video.removeEventListener('loadedmetadata', checkPicture);
    video.removeEventListener('error', failed);
    release();
  };
}
