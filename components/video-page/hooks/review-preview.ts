import Hls from 'hls.js';
import { forgetLocalReview, localReviewFile } from '@/lib/client/local-review';
import { versionPlaybackEndpoint } from './use-bunny-playback-source';
import { parseMasterPlaylistLevels } from './quality-preference';

type Preview = 'local' | 'server';

// Only one source owns the video element. Probe the master independently so
// a missing manifest never interrupts a working preview.
export function startReviewPreview({
  video,
  versionId,
  useHlsJs,
  playlist,
  refresh,
  onSource,
  onReady,
}: {
  video: HTMLVideoElement;
  versionId: string;
  useHlsJs: boolean;
  playlist: () => string;
  refresh: () => void;
  onSource: (type: Preview | null) => void;
  onReady: () => void;
}) {
  const endpoint = versionPlaybackEndpoint(versionId);
  const file = localReviewFile(versionId);
  let url: string | undefined;
  let hls: Hls | undefined;
  let source: Preview | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let nextProbe = 0;
  let nextPreview = 0;
  const controller = new AbortController();

  function release() {
    hls?.destroy();
    hls = undefined;
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    source = null;
  }

  function failed() {
    if (stopped || !source) return;
    if (source === 'local') forgetLocalReview(versionId);
    else nextPreview = Date.now() + 30_000;
    release();
    video.removeAttribute('src');
    video.load();
    onSource(null);
  }

  function checkPicture() {
    if (!video.videoWidth || !video.videoHeight) failed();
  }

  function playServer() {
    source = 'server';
    onSource(source);
    const manifest = endpoint + '?preview=index.m3u8';
    if (useHlsJs) {
      const player = new Hls({ startPosition: 0 });
      hls = player;
      player.on(Hls.Events.ERROR, (_, data) => {
        if (player === hls && data.fatal) failed();
      });
      player.attachMedia(video);
      player.loadSource(manifest);
    } else {
      video.src = manifest;
      video.load();
    }
  }

  async function probe() {
    const options = () => ({
      cache: 'no-store' as const,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
    });
    const status = await fetch(endpoint + '?preview=status', options())
      .then(async (response) => (response.ok ? (await response.json()).data : null))
      .catch(() => null);
    if (stopped) return;
    if (status?.available && !source && Date.now() >= nextPreview) playServer();
    if (status?.ready || Date.now() >= nextProbe) {
      const available = await fetch(playlist(), options())
        .then(async (response) => {
          if (response.status === 403 && !stopped) refresh();
          return response.ok && parseMasterPlaylistLevels(await response.text()).length > 0;
        })
        .catch(() => false);
      if (stopped) return;
      if (available) {
        forgetLocalReview(versionId);
        onReady();
        return;
      }
      nextProbe = Date.now() + (source ? 12000 : 3000);
    }
    timer = setTimeout(probe, 4000);
  }

  video.addEventListener('loadedmetadata', checkPicture);
  video.addEventListener('error', failed);
  if (file) {
    source = 'local';
    onSource(source);
    url = URL.createObjectURL(file);
    video.src = url;
    video.load();
  }
  void probe();

  return () => {
    stopped = true;
    controller.abort();
    clearTimeout(timer);
    video.removeEventListener('loadedmetadata', checkPicture);
    video.removeEventListener('error', failed);
    release();
  };
}
