import { createHmac } from 'node:crypto';
import { isBunnyVideoId, BUNNY_PLAYBACK_TOKEN_TTL_SECONDS } from '@/lib/bunny-cdn-token';
import { hasR2Config } from '@/lib/feature-flags';
import {
  createPresignedVideoPutUrl,
  deleteR2Object,
  headVideoObject,
  signReviewCopy,
} from '@/lib/r2';
import { REVIEW_MAX_BYTES, REVIEW_MIN_BYTES, REVIEW_TTL_MS } from '@/lib/review-copy';

// The caller never supplies an object key. Each Bunny upload gets a single
// opaque key, outside the single-filename media proxy's namespace.
function copyKey(videoId: string) {
  const secret = process.env.BUNNY_UPLOAD_TOKEN_SECRET || process.env.NEXTAUTH_SECRET;
  if (!hasR2Config() || !secret || !isBunnyVideoId(videoId)) return null;
  const digest = createHmac('sha256', secret)
    .update('review-copy:' + videoId)
    .digest('hex');
  return 'videos/review-previews/' + digest + '.mp4';
}

export async function createReviewPut(videoId: string, bytes: number) {
  const key = copyKey(videoId);
  if (!key || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > REVIEW_MAX_BYTES) return null;
  return createPresignedVideoPutUrl(key, 'video/mp4', BigInt(bytes), 900);
}

export async function reviewCopyUrl(version: {
  videoId: string;
  sizeBytes: bigint;
  createdAt: Date;
}) {
  const remaining = version.createdAt.getTime() + REVIEW_TTL_MS - Date.now();
  if (version.sizeBytes <= BigInt(REVIEW_MIN_BYTES) || remaining < 1000) return;
  const key = copyKey(version.videoId);
  if (!key) return;
  try {
    const head = await headVideoObject(key, AbortSignal.timeout(1500));
    if (
      !head ||
      head.contentType !== 'video/mp4' ||
      head.contentLength <= BigInt(0) ||
      head.contentLength > BigInt(REVIEW_MAX_BYTES)
    )
      return;
    const ttl = Math.min(
      remaining,
      head.lastModified ? head.lastModified.getTime() + REVIEW_TTL_MS - Date.now() : remaining
    );
    if (ttl < 1000) return;
    return await signReviewCopy(
      key,
      Math.min(BUNNY_PLAYBACK_TOKEN_TTL_SECONDS, Math.floor(ttl / 1000))
    );
  } catch {
    // A missing preview store must never block the main playback grant.
    return;
  }
}

export async function dropReviewCopy(videoId: string) {
  const key = copyKey(videoId);
  if (!key) return;
  try {
    await deleteR2Object(key, AbortSignal.timeout(2000));
  } catch {
    // Unclaimed copies are also swept by r2:cleanup-orphans.
    console.warn('Could not remove the temporary review copy.');
  }
}
