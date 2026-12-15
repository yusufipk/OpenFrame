import Hls, { type ErrorData } from 'hls.js';

// Bunny can publish a placeholder playlist with HTTP 200 before the first
// rendition has segments. Once playback starts, keep normal error recovery.
export function isPendingBunnyStream(data: ErrorData, video: HTMLVideoElement) {
  const code = data.response?.code;
  const pendingStatus = code === undefined || [0, 403, 404, 423, 429, 503].includes(code);
  if (
    pendingStatus &&
    (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
      data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT)
  )
    return true;
  return (
    video.readyState < HTMLMediaElement.HAVE_METADATA &&
    ((data.type === Hls.ErrorTypes.NETWORK_ERROR && pendingStatus) ||
      ((code === 200 || pendingStatus) &&
        (data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR ||
          data.details === Hls.ErrorDetails.LEVEL_EMPTY_ERROR)) ||
      (!data.details && !data.type))
  );
}
