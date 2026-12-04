/**
 * File-name helpers shared by the server, which names CDN downloads, and the
 * browser, which names the files it saves itself.
 */

export const VIDEO_MIME_EXTENSIONS: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
};

/** Longest name the server puts on a download, before the extension. */
const MAX_DOWNLOAD_STEM_LENGTH = 150;

/** Strips the characters Windows and macOS reject in a file name. */
export function sanitizeDownloadFileName(value: string): string {
  return value
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "<video title> <version label>", or "<video title> v<number>" without a label. */
export function versionDownloadStem(
  videoTitle: string,
  version: { versionLabel: string | null; versionNumber: number }
): string {
  const label = version.versionLabel?.trim();
  return (
    sanitizeDownloadFileName(
      label ? `${videoTitle} ${label}` : `${videoTitle} v${version.versionNumber}`
    ) || 'video'
  );
}

/**
 * The file name a CDN download is saved under.
 *
 * `requestedStem` is the name a caller asked for. It is only ever a stem: the
 * extension always comes from what the file is, so a link crafted with
 * `name=invoice.exe` saves a video as `invoice.exe.mov`, never as an executable.
 */
export function cdnDownloadFileName(
  requestedStem: string | null,
  fallbackStem: string,
  contentType: string | null
): string {
  const requested = sanitizeDownloadFileName(requestedStem ?? '')
    .slice(0, MAX_DOWNLOAD_STEM_LENGTH)
    .trim();
  const stem = requested || fallbackStem.slice(0, MAX_DOWNLOAD_STEM_LENGTH).trim() || 'video';
  const mime = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return `${stem}.${VIDEO_MIME_EXTENSIONS[mime] ?? 'mp4'}`;
}
