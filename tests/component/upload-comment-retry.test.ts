import { afterEach, expect, it, vi } from 'vitest';
import { toast, type Action, type ToastT } from 'sonner';
import type { Comment } from '@/components/video-page/types';
import {
  postUploadThreads,
  stageAttachment,
  releaseAttachments,
} from '@/lib/client/upload-attachments';
import { unloadGuardCount } from '@/lib/client/unload-guard';

const file = new File(['clip'], 'clip.mp4');
function submit(version: string, withReply = false) {
  const url = stageAttachment(file, new File(['image'], 'frame.png', { type: 'image/png' }));
  const note: Comment = {
    id: 'local',
    content: 'Here',
    timestamp: 1,
    timestampEnd: null,
    voiceUrl: null,
    voiceDuration: null,
    images: [{ id: 'image', url }],
    annotationData: null,
    isResolved: false,
    createdAt: '',
    author: null,
    guestName: 'You',
    tag: null,
    replies: [],
  };
  if (withReply) note.replies.push({ ...note, id: 'reply', images: [] });
  return postUploadThreads(file, [note], 'video', version, 'owner');
}
// Use Sonner's actual merged state. A spy on toast.info misses stale callbacks.
function latest(version: string) {
  const state = toast.getToasts().find((t) => t.id === 'upload-comments-' + version);
  if (!state || !('type' in state)) throw new Error('No upload notification');
  return state as ToastT;
}
afterEach(() => {
  window.dispatchEvent(new Event('openframe:reviews-cleared'));
  releaseAttachments(file);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('clears stale retry actions across an error, throttling and success', async () => {
  vi.useFakeTimers();
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: { url: '/first.png' } }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ data: { id: 'saved' } }));
  vi.stubGlobal('fetch', send);
  await submit('retry');
  const error = latest('retry');
  expect(error.type).toBe('error');
  expect(unloadGuardCount()).toBe(0);
  const click = (error.action as Action).onClick;
  const event = { preventDefault: vi.fn() } as unknown as Parameters<typeof click>[0];
  click(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(latest('retry')).toMatchObject({ type: 'info', duration: Infinity });
  await vi.advanceTimersByTimeAsync(0);
  const pending = latest('retry');
  expect(pending.type).toBe('info');
  expect(pending.duration).toBe(Infinity);
  expect(pending.action).toBeUndefined();
  expect(pending.onDismiss).toBeUndefined();
  click(event);
  error.onDismiss?.(error);
  expect(unloadGuardCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(61000);
  expect(send).toHaveBeenCalledTimes(4);
  const saved = latest('retry');
  expect(saved.type).toBe('success');
  expect(saved.action).toBeUndefined();
  expect(saved.onDismiss).toBeUndefined();
  expect(saved.duration).toBe(5000);
  expect(unloadGuardCount()).toBe(0);
});

it('stops automatic retries after three quota windows without progress', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async () => new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', send);
  await submit('busy');
  await vi.advanceTimersByTimeAsync(5 * 61000);
  expect(send).toHaveBeenCalledTimes(4);
  const failure = latest('busy');
  expect(failure.type).toBe('error');
  expect(unloadGuardCount()).toBe(0);
  const click = (failure.action as Action).onClick;
  click({ preventDefault: vi.fn() } as unknown as Parameters<typeof click>[0]);
  await vi.advanceTimersByTimeAsync(61000);
  expect(send).toHaveBeenCalledTimes(6);
  expect(latest('busy').type).toBe('info');
  expect(unloadGuardCount()).toBe(1);
  window.dispatchEvent(new Event('openframe:reviews-cleared'));
  await vi.advanceTimersByTimeAsync(61000);
  expect(send).toHaveBeenCalledTimes(6);
  expect(unloadGuardCount()).toBe(0);
});

it('resets the retry budget after a parent succeeds before its reply', async () => {
  vi.useFakeTimers();
  const limited = () => new Response(null, { status: 429 });
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: { url: '/first.png' } }))
    .mockImplementationOnce(limited)
    .mockImplementationOnce(limited)
    .mockResolvedValueOnce(Response.json({ data: { id: 'parent' } }))
    .mockImplementationOnce(limited)
    .mockImplementationOnce(limited)
    .mockImplementationOnce(limited)
    .mockResolvedValueOnce(Response.json({ data: { id: 'reply' } }));
  vi.stubGlobal('fetch', send);
  await submit('progress', true);
  await vi.advanceTimersByTimeAsync(5 * 61000);
  expect(send).toHaveBeenCalledTimes(8);
  expect(latest('progress').type).toBe('success');
  expect(unloadGuardCount()).toBe(0);
});

it.each([true, false])(
  'reuploads an expired image just once (replacement expired %s)',
  async (expired) => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: { url: '/old.png' } }))
      .mockResolvedValueOnce(
        Response.json({ error: 'Image upload expired. Please upload again.' }, { status: 400 })
      )
      .mockResolvedValueOnce(Response.json({ data: { url: '/new.png' } }))
      .mockResolvedValueOnce(
        expired
          ? Response.json({ error: 'Image upload expired. Please upload again.' }, { status: 400 })
          : Response.json({ data: { id: 'saved' } })
      );
    vi.stubGlobal('fetch', send);
    await submit('expiry');
    if (expired) expect(latest('expiry').type).toBe('error');
    expect(send).toHaveBeenCalledTimes(4);
    expect(JSON.parse(send.mock.calls[3][1].body).imageUrls).toEqual(['/new.png']);
    expect(send.mock.calls[0][1].headers['x-openframe-upload-owner']).toBe('owner');
    expect(unloadGuardCount()).toBe(0);
  }
);
