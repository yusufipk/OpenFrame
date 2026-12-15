'use client';

import { toast } from 'sonner';
import type { Comment, CommentReply } from '@/components/video-page/types';
import { beginUnloadGuard } from './unload-guard';

const attachments = new WeakMap<File, Map<string, File>>();
export function stageAttachment(source: File, file: File) {
  const files = attachments.get(source) ?? new Map<string, File>();
  attachments.set(source, files);
  const url = URL.createObjectURL(file);
  files.set(url, file);
  return url;
}
// A failed original upload can be retried with the same File. Drop object
// URLs on unmount, but retain the files as long as the queue entry exists.
const suspended = new WeakSet<File>();
export function suspendAttachments(source: File) {
  const files = attachments.get(source);
  if (!files) return;
  for (const url of files.keys()) URL.revokeObjectURL(url);
  suspended.add(source);
}

export function resumeAttachments(source: File, comments: Comment[]) {
  if (!suspended.delete(source)) return;
  const files = attachments.get(source);
  if (!files) return;
  const restore = (url: string) => {
    const attachment = files.get(url);
    return attachment ? stageAttachment(source, attachment) : url;
  };
  const renew = (note: CommentReply) => ({
    ...note,
    voiceUrl: note.voiceUrl ? restore(note.voiceUrl) : null,
    images: note.images.map((image) => ({ ...image, url: restore(image.url) })),
  });
  return comments.map((c) => ({ ...c, ...renew(c), replies: c.replies.map(renew) }));
}
export function releaseAttachments(source: File, keep: Comment[] = []) {
  const files = attachments.get(source);
  if (!files) return;
  const used = new Set(
    keep
      .flatMap((c) => [c, ...c.replies])
      .flatMap((c) => [c.voiceUrl, ...c.images.map((i) => i.url)])
  );
  for (const url of files.keys())
    if (!used.has(url)) {
      URL.revokeObjectURL(url);
      files.delete(url);
    }
  if (!files.size) attachments.delete(source);
}

export function needsVideo(comment: Comment) {
  return !!(comment.voiceUrl || comment.images.length || comment.replies.length);
}

export function commentBody(comment: CommentReply) {
  return {
    content: comment.content?.trim() ?? '',
    timestamp: comment.timestamp,
    timestampEnd: comment.timestampEnd,
    annotationData: comment.annotationData ? JSON.parse(comment.annotationData) : null,
    tagId: comment.tag?.id ?? null,
  };
}

// Attachments require a real video ID. Use the same permission and storage
// checks as the saved player, and keep replies behind their saved parent.
export async function postUploadThreads(
  source: File,
  comments: Comment[],
  videoId: string,
  versionId: string,
  owner: string
) {
  const threads = comments.filter(needsVideo);
  if (!threads.length) return;
  const files = new Map(attachments.get(source));
  const posted = new Map<string, string>();
  const uploaded = new Map<string, string>();
  const controller = new AbortController();
  const reset = () => {
    files.clear();
    controller.abort();
  };
  window.addEventListener('openframe:reviews-cleared', reset, { once: true });
  const { signal } = controller;
  const headers = { 'x-openframe-upload-owner': owner };
  const cleanup = () => {
    window.removeEventListener('openframe:reviews-cleared', reset);
    files.clear();
    controller.abort();
  };
  async function media(url: string, kind: 'image' | 'audio') {
    const known = uploaded.get(url);
    if (known) return known;
    const file = files.get(url);
    if (!file) throw new Error('Missing local attachment');
    const body = new FormData();
    body.append(kind, file);
    body.append('videoId', videoId);
    const result = await fetch('/api/upload/' + kind, { method: 'POST', body, signal, headers });
    const path = result.ok && (await result.json()).data?.url;
    if (!path) throw new Error('Attachment upload failed');
    uploaded.set(url, path);
    return path as string;
  }
  async function post(note: CommentReply, parentId?: string) {
    const known = posted.get(note.id);
    if (known) return known;
    const imageUrls = await Promise.all(note.images.map((image) => media(image.url, 'image')));
    const voiceUrl = note.voiceUrl ? await media(note.voiceUrl, 'audio') : undefined;
    const result = await fetch('/api/versions/' + encodeURIComponent(versionId) + '/comments', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({
        ...commentBody(note),
        parentId,
        imageUrls,
        voiceUrl,
        voiceDuration: note.voiceDuration,
      }),
    });
    const id = result.ok && (await result.json()).data?.id;
    if (!id) throw new Error('Comment could not be saved');
    posted.set(note.id, id);
    return id as string;
  }
  async function submit() {
    if (signal.aborted) return;
    const release = beginUnloadGuard();
    try {
      for (const thread of threads) {
        const id = await post(thread);
        for (const reply of thread.replies) await post(reply, id);
      }
      cleanup();
    } catch {
      if (!signal.aborted)
        toast.error('Video saved. Some comments could not be posted.', {
          duration: Infinity,
          action: { label: 'Retry', onClick: () => void submit() },
          onDismiss: cleanup,
        });
    } finally {
      release();
    }
  }
  await submit();
}
