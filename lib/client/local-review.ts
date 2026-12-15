'use client';

import {
  clearReviewTickets,
  releaseReview,
  restoreOnReload,
  shareForReload,
} from './review-reload';
import {
  getVideoExtensionFromFileName,
  getVideoMimeFromExtension,
} from '@/lib/video-upload-validation';

function localVideoType(file: File) {
  const extension = getVideoExtensionFromFileName(file.name);
  return extension && getVideoMimeFromExtension(extension);
}

// A file picker or a drop can supply any MIME type. A Blob slice shares the
// file bytes but exposes only a known video type, even when opened separately.
export function localVideoUrl(file: File): string | undefined {
  const type = localVideoType(file);
  if (!type) return;
  const url = URL.createObjectURL(file.slice(0, file.size, type));
  // A local object URL has one opaque ID under the current origin. Never
  // forward an arbitrary URL or a document fragment to the player.
  const prefix = `blob:${window.location.origin}/`;
  const id = url.slice(prefix.length);
  if (!url.startsWith(prefix) || !/^[a-zA-Z0-9-]+$/.test(id)) {
    URL.revokeObjectURL(url);
    return;
  }
  return prefix + encodeURIComponent(id);
}

// File handles stay in this tab. Never persist the contents or a blob URL.
const recent = new Map<
  string,
  { file: File; time: number; until: number; timer: ReturnType<typeof setTimeout> }
>();

export function forgetLocalReview(versionId: string) {
  clearTimeout(recent.get(versionId)?.timer);
  recent.delete(versionId);
  releaseReview(versionId);
}

export function rememberLocalReview(versionId: string, file: File, time = 0) {
  forgetLocalReview(versionId);
  cacheFile(versionId, file, time, Date.now() + 2 * 60 * 60 * 1000);
}

function cacheFile(versionId: string, file: File, time: number, until: number) {
  if (!localVideoType(file)) return;
  const oldest = recent.keys().next().value;
  if (recent.size >= 8 && oldest) forgetLocalReview(oldest);
  recent.set(versionId, {
    file,
    time,
    until,
    timer: setTimeout(() => forgetLocalReview(versionId), until - Date.now()),
  });
}

export function localReviewFile(versionId: string) {
  return recent.get(versionId)?.file;
}

export function takeUploadTime(versionId: string) {
  const entry = recent.get(versionId);
  if (!entry) return 0;
  const time = entry.time;
  entry.time = 0;
  return time;
}

export function clearLocalReviews() {
  for (const id of recent.keys()) forgetLocalReview(id);
  clearReviewTickets();
}

// Called only after the playback endpoint has authorized this version.
export function reconnectLocalReview(version: string, owner: string, signal: AbortSignal) {
  const entry = recent.get(version);
  if (entry) {
    shareForReload(version, owner, entry.file, entry.until);
    return;
  }
  return restoreOnReload(version, owner, signal)?.then((result) => {
    if (result && !signal.aborted && !recent.has(version))
      cacheFile(version, result.file, 0, result.until);
  });
}
