import { forgetLocalReview, localReviewFile, localVideoUrl } from '@/lib/client/local-review';
import { versionPlaybackEndpoint } from './use-bunny-playback-source';

// A master can list renditions before any segments exist. Only probe playlists
// under the granted video directory, stopping at the first usable rendition.
async function hasSegments(master: string, signal: AbortSignal, refresh: () => void) {
  const read = async (url: string) => {
    const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal });
    if (response.status === 403 && !signal.aborted) refresh();
    return response.ok && !signal.aborted ? response.text() : '';
  };
  const text = await read(master);
  const directory = new URL('.', master);
  const variants = text.matchAll(/^#EXT-X-STREAM-INF:[^\r\n]*\r?\n([^#\r\n]+)/gm);
  let attempts = 0;
  for (const [, uri] of variants) {
    if (signal.aborted || attempts >= 8) break;
    let variant: URL;
    try {
      variant = new URL(uri.trim(), directory);
    } catch {
      continue;
    }
    if (!variant.href.startsWith(directory.href) || !variant.pathname.endsWith('.m3u8')) continue;
    attempts++;
    const body = await read(variant.href).catch(() => '');
    if (/^#EXTINF:.*\r?\n[^#\r\n]/m.test(body)) return true;
  }
  return false;
}

export function startReviewPreview({
  video,
  versionId,
  owner,
  retrying = false,
  keepOriginal = false,
  playlist,
  refresh,
  originalUrl,
  onSource,
  onReady,
}: {
  video: HTMLVideoElement;
  versionId: string;
  owner?: string | null;
  retrying?: boolean;
  keepOriginal?: boolean;
  playlist: () => string;
  refresh: () => void;
  originalUrl?: string;
  onSource: (source: 'local' | 'original' | null) => void;
  onReady: () => void;
}) {
  const file = keepOriginal ? undefined : localReviewFile(versionId, owner);
  const blob = file && localVideoUrl(file);
  let url = file ? blob : originalUrl;
  if (file && !blob) forgetLocalReview(versionId);
  let timer: ReturnType<typeof setTimeout>;
  let notificationTimer: ReturnType<typeof setTimeout>;
  let checking = false;
  let checkAgain = false;
  const controller = new AbortController();
  const { signal } = controller;

  function release() {
    if (url && url === blob) URL.revokeObjectURL(url);
    url = undefined;
  }

  function failed() {
    if (!url) return;
    if (url === blob) forgetLocalReview(versionId);
    onSource(null);
    release();
    video.removeAttribute('src');
    video.load();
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
    const available = await hasSegments(
      playlist(),
      AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      refresh
    ).catch(() => false);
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

  const clearLocal = () => {
    if (!blob || url !== blob) return;
    controller.abort();
    clearTimeout(timer);
    clearTimeout(notificationTimer);
    onSource(null);
    release();
    video.removeAttribute('src');
    video.load();
  };
  window.addEventListener('openframe:reviews-cleared', clearLocal, { signal });
  video.addEventListener('loadedmetadata', checkPicture);
  video.addEventListener('error', failed);
  if (url) {
    onSource(url === blob ? 'local' : 'original');
    if (!keepOriginal) {
      video.src = url;
      video.load();
    }
  }
  if (keepOriginal || (file && !retrying)) void probe();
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
