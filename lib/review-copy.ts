// Decimal GB matches the sizes users see in most file managers.
export const REVIEW_MIN_BYTES = 7_000_000_000;
export const REVIEW_MAX_BYTES = 768 * 1024 * 1024;
export const REVIEW_TTL_MS = 24 * 60 * 60 * 1000;

export const REVIEW_JOB_MS = 30 * 60 * 1000;

// Leave room for MP4 overhead and variable bitrate peaks.
export function reviewBitrate(seconds: number, audioBits = 192000) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  const budget = Math.floor((REVIEW_MAX_BYTES * 8 * 0.9) / seconds - audioBits);
  return budget >= 500000 ? Math.min(2400000, budget) : 0;
}
