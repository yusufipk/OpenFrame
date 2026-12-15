'use client';
import { clearUploadHandoffs } from './upload-review';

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

export function localVideoType(file: File) {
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
  { owner: string; file: File; time: number; until: number; timer: ReturnType<typeof setTimeout> }
>();

export function forgetLocalReview(versionId: string) {
  clearTimeout(recent.get(versionId)?.timer);
  recent.delete(versionId);
  releaseReview(versionId);
}

export function rememberLocalReview(versionId: string, owner: string, file: File, time = 0) {
  forgetLocalReview(versionId);
  cacheFile(versionId, owner, file, time, Date.now() + 2 * 60 * 60 * 1000);
}

function cacheFile(versionId: string, owner: string, file: File, time: number, until: number) {
  if (!owner || !localVideoType(file)) return;
  const oldest = recent.keys().next().value;
  if (recent.size >= 8 && oldest) forgetLocalReview(oldest);
  recent.set(versionId, {
    owner,
    file,
    time,
    until,
    timer: setTimeout(() => forgetLocalReview(versionId), until - Date.now()),
  });
}

// Background tabs may wake up before their expiry timers run.
function currentReview(versionId: string) {
  const entry = recent.get(versionId);
  if (entry && entry.until <= Date.now()) {
    forgetLocalReview(versionId);
    return;
  }
  return entry;
}

export function localReviewFile(versionId: string, owner?: string | null) {
  const entry = currentReview(versionId);
  return owner && entry?.owner === owner ? entry.file : undefined;
}

export function takeUploadTime(versionId: string, owner: string) {
  const entry = currentReview(versionId);
  if (!entry || entry.owner !== owner) return 0;
  const time = entry.time;
  entry.time = 0;
  return time;
}

function clearReviews() {
  clearUploadHandoffs();
  for (const id of recent.keys()) forgetLocalReview(id);
  clearReviewTickets();
  window.dispatchEvent(new Event('openframe:reviews-cleared'));
}

const resetKey = 'openframe:reset-local-reviews';
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === resetKey) clearReviews();
  });
}

export function clearLocalReviews() {
  clearReviews();
  try {
    localStorage.setItem(resetKey, crypto.getRandomValues(new Uint32Array(4)).join('-'));
  } catch {
    /* Storage may be disabled. */
  }
}

// Called only after the playback endpoint has authorized this version.
export function reconnectLocalReview(version: string, owner: string, signal: AbortSignal) {
  const entry = currentReview(version);
  if (entry && entry.owner !== owner) {
    forgetLocalReview(version);
    return;
  }
  if (entry) {
    shareForReload(version, owner, entry.file, entry.until);
    return;
  }
  return restoreOnReload(version, owner, signal)?.then((result) => {
    // The account can reset between delivery of the worker reply and this callback.
    if (!result?.isCurrent()) return;
    if (signal.aborted || recent.has(version) || result.until <= Date.now()) {
      result.detach();
      return;
    }
    cacheFile(version, owner, result.file, 0, result.until);
  });
}
