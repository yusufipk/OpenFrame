'use client';

import type { UploadComment } from '@/lib/upload-comments';

// Each File belongs to one queue entry. The notes live only for its lifetime,
// including a retry of a failed upload with the same File.
type Review = { draft?: string; comments: UploadComment[]; saving: boolean; time: number };
const reviews = new WeakMap<File, Review>();
const listeners = new Set<() => void>();

export function subscribeReview(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readReview(file: File) {
  return reviews.get(file);
}

export function updateReview(file: File, changes: Partial<Review>) {
  const review = reviews.get(file) ?? { comments: [], saving: false, time: 0 };
  reviews.set(file, { ...review, ...changes });
  listeners.forEach((listener) => listener());
}

export function freezeReview(file?: File | null) {
  if (!file) return;
  updateReview(file, { saving: true });
  const comments = reviews.get(file)?.comments;
  return comments?.length ? comments : undefined;
}

const handoffs = new Map<string, { draft?: string; time?: number }>();
export function takeUploadDraft(version: string) {
  const entry = handoffs.get(version);
  const text = entry?.draft;
  if (entry) entry.draft = undefined;
  return text;
}
export function takeR2Time(version: string) {
  const entry = handoffs.get(version);
  const time = entry?.time;
  if (entry) entry.time = undefined;
  return time;
}

export function finishReview(file: File, saved: boolean, version?: string, r2 = false) {
  if (saved) {
    const review = reviews.get(file);
    if (version && review && (review.draft || (r2 && review.time))) {
      const entry = { draft: review.draft, time: r2 ? review.time : undefined };
      handoffs.set(version, entry);
      setTimeout(() => {
        if (handoffs.get(version) === entry) handoffs.delete(version);
      }, 120000);
    }
    reviews.delete(file);
  } else if (reviews.has(file)) updateReview(file, { saving: false });
}
