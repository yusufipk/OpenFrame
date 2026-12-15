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

class UploadThrottled extends Error {
  constructor(readonly delay: number) {
    super('Waiting for upload quota');
  }
}
function checkLimit(response: Response) {
  if (response.status !== 429) return;
  const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
  throw new UploadThrottled(
    reset > Date.now() ? Math.min(reset - Date.now() + 1000, 61000) : 61000
  );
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
  const keys = new Map<CommentReply, string>();
  const posted = new Map<CommentReply, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const toastId = 'upload-comments-' + versionId;
  let delayed = false;
  let throttles = 0;
  // Sonner merges updates with the old notification, including its handlers.
  const statusToast = { id: toastId, action: undefined, onDismiss: undefined };
  function showPending() {
    toast.info('Saving remaining comments in this tab…', { ...statusToast, duration: Infinity });
  }

  const uploaded = new Map<string, string>();
  const controller = new AbortController();
  let release = beginUnloadGuard();
  const reset = () => {
    if (delayed) toast.dismiss(toastId);
    release();
    clearTimeout(timer);
    files.clear();
    controller.abort();
  };
  window.addEventListener('openframe:reviews-cleared', reset, { once: true });
  const { signal } = controller;
  const headers = { 'x-openframe-upload-owner': owner };
  const cleanup = () => {
    window.removeEventListener('openframe:reviews-cleared', reset);
    reset();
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
    checkLimit(result);
    const path = result.ok && (await result.json()).data?.url;
    if (!path) throw new Error('Attachment upload failed');
    uploaded.set(url, path);
    return path as string;
  }
  async function post(note: CommentReply, parentId?: string, refresh = true): Promise<string> {
    const known = posted.get(note);
    if (known) return known;
    if (!keys.has(note))
      keys.set(
        note,
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
          n.toString(16).padStart(2, '0')
        ).join('')
      );
    const results = await Promise.allSettled(note.images.map((image) => media(image.url, 'image')));
    const imageUrls = results.map((item) => {
      if (item.status === 'rejected') throw item.reason;
      return item.value;
    });
    const voiceUrl = note.voiceUrl ? await media(note.voiceUrl, 'audio') : undefined;
    const result = await fetch('/api/versions/' + encodeURIComponent(versionId) + '/comments', {
      method: 'POST',
      headers: {
        ...headers,
        'x-openframe-note': keys.get(note)!,
        'content-type': 'application/json',
      },
      signal,
      body: JSON.stringify({
        ...commentBody(note),
        parentId,
        imageUrls,
        voiceUrl,
        voiceDuration: note.voiceDuration,
      }),
    });
    checkLimit(result);
    if (refresh && result.status === 400 && (voiceUrl || imageUrls.length)) {
      const message = (await result.json().catch(() => null))?.error;
      if (typeof message === 'string' && message.includes('upload expired')) {
        for (const image of note.images) uploaded.delete(image.url);
        if (note.voiceUrl) uploaded.delete(note.voiceUrl);
        return post(note, parentId, false);
      }
    }
    const id = result.ok && (await result.json()).data?.id;
    if (!id) throw new Error('Comment could not be saved');
    posted.set(note, id);
    throttles = 0;
    return id as string;
  }
  async function submit() {
    if (signal.aborted) return;
    try {
      for (const thread of threads) {
        const id = await post(thread);
        for (const reply of thread.replies) await post(reply, id);
      }
      if (delayed) {
        delayed = false;
        toast.success('Upload comments saved.', { ...statusToast, duration: 5000 });
      }
      cleanup();
    } catch (error) {
      if (signal.aborted) return;
      delayed = true;
      if (error instanceof UploadThrottled && throttles < 3) {
        throttles++;
        showPending();
        timer = setTimeout(() => void submit(), error.delay);
        return;
      }
      release();
      // A stale click or dismiss must not affect a later submission.
      let waitingForRetry = true;
      toast.error('Video saved. Some comments could not be posted.', {
        id: toastId,
        duration: Infinity,
        action: {
          label: 'Retry',
          onClick: (event) => {
            event.preventDefault();
            if (!waitingForRetry || signal.aborted) return;
            waitingForRetry = false;
            throttles = 0;
            release = beginUnloadGuard();
            showPending();
            void submit();
          },
        },
        onDismiss: () => {
          if (!waitingForRetry || signal.aborted) return;
          waitingForRetry = false;
          cleanup();
        },
      });
    }
  }
  await submit();
}
