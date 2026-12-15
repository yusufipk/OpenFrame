'use client';

import {
  getVideoExtensionFromFileName,
  getVideoMimeFromExtension,
} from '@/lib/video-upload-validation';

// A file picker or a drop can supply any MIME type. A Blob slice shares the
// file bytes but exposes only a known video type, even when opened separately.
export function localVideoUrl(file: File): string | undefined {
  const extension = getVideoExtensionFromFileName(file.name);
  const type = extension && getVideoMimeFromExtension(extension);
  if (!type) return;
  return URL.createObjectURL(file.slice(0, file.size, type));
}

// File handles stay in this tab. Never persist the contents or a blob URL.
const recent = new Map<string, { file: File; timer: ReturnType<typeof setTimeout> }>();

export function forgetLocalReview(versionId: string) {
  clearTimeout(recent.get(versionId)?.timer);
  recent.delete(versionId);
}

export function rememberLocalReview(versionId: string, file: File) {
  forgetLocalReview(versionId);
  const oldest = recent.keys().next().value;
  if (recent.size >= 8 && oldest) forgetLocalReview(oldest);
  recent.set(versionId, {
    file,
    timer: setTimeout(() => forgetLocalReview(versionId), 2 * 60 * 60 * 1000),
  });
}

export function localReviewFile(versionId: string) {
  return recent.get(versionId)?.file;
}
