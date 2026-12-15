import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNNY_TUS_OPTIONS, pinToCreatedUpload } from '@/lib/client/bunny-tus';

// Vitest resolves the Node entry by default. Exercise the actual browser adapter
// and retry logic, replacing only the wire with controlled XHR events.
const { Upload }: typeof import('tus-js-client') = createRequire(import.meta.url)(
  'tus-js-client/lib.es5/browser/index.js'
);
const uploadUrl = 'https://video.bunnycdn.com/tusupload/one';

function respond(xhr: XMLHttpRequest, status: number, headers: Record<string, string>) {
  Object.defineProperty(xhr, 'status', { value: status });
  vi.spyOn(xhr, 'getResponseHeader').mockImplementation((name) => headers[name] ?? null);
  xhr.dispatchEvent(new ProgressEvent('load'));
  xhr.dispatchEvent(new ProgressEvent('loadend'));
}

async function startUpload() {
  const sent: XMLHttpRequest[] = [];
  const open = vi.spyOn(XMLHttpRequest.prototype, 'open');
  vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (this: XMLHttpRequest) {
    sent.push(this);
  });
  const abort = vi.spyOn(XMLHttpRequest.prototype, 'abort').mockImplementation(function (
    this: XMLHttpRequest
  ) {
    this.dispatchEvent(new ProgressEvent('abort'));
    this.dispatchEvent(new ProgressEvent('loadend'));
  });
  const onSuccess = vi.fn();
  const onError = vi.fn();
  const upload = new Upload(new File(['data'], 'clip.mov'), {
    ...BUNNY_TUS_OPTIONS,
    onSuccess,
    onError,
  });
  pinToCreatedUpload(upload);
  upload.start();
  await vi.advanceTimersByTimeAsync(0);
  respond(sent[0], 201, { Location: uploadUrl });
  await vi.advanceTimersByTimeAsync(0);
  expect(open.mock.calls.map(([method]) => method)).toEqual(['POST', 'PATCH']);
  return { upload, sent, open, abort, onSuccess, onError };
}

describe('Bunny upload idle timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('checks the same upload after a missing final response without resending completed bytes', async () => {
    const { sent, open, abort, onSuccess, onError } = await startUpload();
    await vi.advanceTimersByTimeAsync(45_000);
    sent[1].upload.dispatchEvent(
      new ProgressEvent('progress', { lengthComputable: true, loaded: 4, total: 4 })
    );
    await vi.advanceTimersByTimeAsync(59_999);
    expect(abort).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(abort).toHaveBeenCalledOnce();
    expect(open).toHaveBeenLastCalledWith('HEAD', uploadUrl, true);
    respond(sent[2], 200, { 'Upload-Offset': '4', 'Upload-Length': '4' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(sent).toHaveLength(3);
    expect(abort).toHaveBeenCalledOnce();
  });

  it('retries a silent offset check and resumes only the missing bytes', async () => {
    const { sent, open, onSuccess } = await startUpload();
    await vi.advanceTimersByTimeAsync(123_001);
    expect(open.mock.calls.slice(2)).toEqual([
      ['HEAD', uploadUrl, true],
      ['HEAD', uploadUrl, true],
    ]);
    const headers = vi.spyOn(XMLHttpRequest.prototype, 'setRequestHeader');
    respond(sent[3], 200, { 'Upload-Offset': '2', 'Upload-Length': '4' });
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenLastCalledWith('PATCH', uploadUrl, true);
    expect(headers).toHaveBeenCalledWith('Upload-Offset', '2');
    respond(sent[4], 204, { 'Upload-Offset': '4' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(5);
  });

  it('does not resume an upload the user cancelled', async () => {
    const { upload, sent, abort, onSuccess, onError } = await startUpload();
    await upload.abort();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(abort).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(2);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
