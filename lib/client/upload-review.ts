'use client';

import type { Comment } from '@/components/video-page/types';
import {
  commentBody,
  needsVideo,
  postUploadThreads,
  releaseAttachments,
} from './upload-attachments';

// Each File belongs to one queue entry. The notes live only for its lifetime,
// including a retry of a failed upload with the same File.
type Review = { draft?: string; comments: Comment[]; saving: boolean; time: number };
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
  if (changes.comments) releaseAttachments(file, changes.comments);
  reviews.set(file, { ...review, ...changes });
  listeners.forEach((listener) => listener());
}

export function freezeReview(file?: File | null) {
  if (!file) return;
  updateReview(file, { saving: true });
  const comments = reviews
    .get(file)
    ?.comments.filter((comment) => !needsVideo(comment))
    .map(commentBody);
  return comments?.length ? comments : undefined;
}

export async function saveUploadThreads(
  file: File,
  videoId?: string,
  version?: { id?: string; uploadedById?: string }
) {
  const comments = reviews.get(file)?.comments;
  if (!comments?.length || !videoId || !version?.id || !version.uploadedById) return;
  await postUploadThreads(file, comments, videoId, version.id, version.uploadedById);
}

type Handoff = { owner: string; draft?: string; time?: number };
const handoffs = new Map<string, Handoff>();

export function clearUploadHandoffs() {
  handoffs.clear();
}
function takeField<K extends 'time' | 'draft'>(
  version: string,
  owner: string,
  field: K
): Handoff[K] | undefined {
  const entry = handoffs.get(version);
  if (!owner || entry?.owner !== owner) return;
  const value = entry[field];
  delete entry[field];
  if (!entry.draft && !entry.time) handoffs.delete(version);
  return value;
}
export const takeUploadDraft = (version: string, owner: string) =>
  takeField(version, owner, 'draft');
export const takeR2Time = (version: string, owner: string) => takeField(version, owner, 'time');

export function finishReview(
  file: File,
  saved: boolean,
  savedVersion?: { id?: string; uploadedById?: string },
  r2 = false
) {
  if (saved) {
    const version = savedVersion?.id;
    const owner = savedVersion?.uploadedById;
    const review = reviews.get(file);
    if (version && owner && review && (review.draft || (r2 && review.time))) {
      const entry = { owner, draft: review.draft, time: r2 ? review.time : undefined };
      handoffs.set(version, entry);
      setTimeout(() => {
        if (handoffs.get(version) === entry) handoffs.delete(version);
      }, 120000);
    }
    releaseAttachments(file);
    reviews.delete(file);
  } else if (reviews.has(file)) updateReview(file, { saving: false });
}
