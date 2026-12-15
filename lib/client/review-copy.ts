'use client';

import { toast } from 'sonner';
import { REVIEW_MIN_BYTES, REVIEW_MAX_BYTES, REVIEW_JOB_MS } from '@/lib/review-copy';

type Grant = {
  projectId: string;
  videoId: string;
  uploadToken: string;
  reviewCopyAvailable?: boolean;
};
type State = {
  status: 'offer' | 'working' | 'done' | 'failed';
  label: string;
  action?: () => void;
  dismiss?: () => void;
  localCopy?: File;
};
const offers = new WeakMap<File, State>();
const listeners = new Set<() => void>();
export const readCopyOffer = (file?: File | null) => (file ? offers.get(file) : undefined);
export function subscribeCopyOffer(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function offerReviewCopy(file: File, grant: Grant) {
  if (
    !grant.reviewCopyAvailable ||
    file.size <= REVIEW_MIN_BYTES ||
    typeof Worker === 'undefined' ||
    typeof VideoEncoder === 'undefined' ||
    typeof VideoDecoder === 'undefined'
  )
    return;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  let background = false;
  const toastId = 'preview-' + grant.videoId;
  let state: State;
  const show = (next?: State) => {
    if (next) {
      state = next;
      offers.set(file, next);
    } else if (offers.get(file) === state) offers.delete(file);
    listeners.forEach((listener) => listener());
    if (background) {
      if (!next) toast.dismiss(toastId);
      else if (next.status === 'working')
        toast(next.label, {
          id: toastId,
          duration: Infinity,
          action: { label: 'Stop', onClick: cancel },
        });
      else
        toast(next.status === 'done' ? '720p preview uploaded' : '720p preview unavailable', {
          id: toastId,
          duration: 4000,
          action: undefined,
        });
    }
  };
  const stop = (result?: State) => {
    worker?.terminate();
    clearTimeout(timer);
    controller.abort();
    show(result);
  };
  const cancel = () => stop();
  const failed = () => {
    if (!controller.signal.aborted)
      stop({ status: 'failed', label: 'Preview unavailable. Original upload continues.' });
  };
  const working = (label: string) => show({ status: 'working', label, action: cancel });
  const upload = async (blob: Blob) => {
    if (!blob.size || blob.size > REVIEW_MAX_BYTES) throw new Error('Invalid preview size');
    const localCopy = new File([blob], 'preview.mp4', { type: 'video/mp4' });
    show({ status: 'working', label: 'Uploading 720p preview', action: cancel, localCopy });
    const { signal } = controller;
    const response = await fetch(
      '/api/projects/' + encodeURIComponent(grant.projectId) + '/videos/bunny-init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal,
        body: JSON.stringify({
          videoId: grant.videoId,
          uploadToken: grant.uploadToken,
          previewSizeBytes: blob.size,
        }),
      }
    );
    if (!response.ok) throw new Error('Preview grant refused');
    const url = (await response.json()).data?.presignedPutUrl;
    if (typeof url !== 'string') throw new Error('Missing preview URL');
    const put = await fetch(url, {
      method: 'PUT',
      body: blob,
      signal,
      headers: { 'content-type': 'video/mp4', 'if-none-match': '*' },
      credentials: 'omit',
      redirect: 'error',
    });
    if (!put.ok) throw new Error('Preview upload failed');
    if (!signal.aborted) stop({ status: 'done', label: '720p preview uploaded', localCopy });
  };
  function start() {
    if (controller.signal.aborted || state.status !== 'offer') return;
    working('Creating 720p preview');
    try {
      worker = new Worker(new URL('./review-copy.worker.ts', import.meta.url), { type: 'module' });
      timer = setTimeout(failed, REVIEW_JOB_MS);
      worker.onerror = failed;
      worker.onmessage = ({ data }) => {
        if (controller.signal.aborted) return;
        if (data.blob instanceof Blob) {
          worker?.terminate();
          void upload(data.blob).catch(failed);
        } else if (typeof data.percent === 'number')
          working('Creating 720p preview · ' + data.percent + '%');
        else failed();
      };
      worker.postMessage(file);
    } catch {
      failed();
    }
  }
  show({
    status: 'offer',
    label: 'Create a 720p preview on this device for smoother playback when sharing?',
    action: start,
    dismiss: cancel,
  });
  return {
    cancel,
    requested: () =>
      state.status === 'done' || (state.status === 'working' && !controller.signal.aborted),
    finish() {
      // The original is ready to save. Let an opted-in job continue in this tab.
      if (state.status === 'working' && !controller.signal.aborted) {
        background = true;
        show(state);
      } else cancel();
    },
  };
}
