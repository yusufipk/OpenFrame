'use client';

import type { UploadComment } from '@/lib/upload-comments';

// Each File belongs to one queue entry. The notes live only for its lifetime,
// including a retry of a failed upload with the same File.
type Review = { comments: UploadComment[]; saving: boolean; time: number };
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

export function finishReview(file: File, saved: boolean) {
  if (saved) reviews.delete(file);
  else if (reviews.has(file)) updateReview(file, { saving: false });
}
