import { describe, expect, it, vi } from 'vitest';
import type { DetailedError, Upload } from 'tus-js-client';
import { BUNNY_TUS_OPTIONS, pinToCreatedUpload } from '@/lib/client/bunny-tus';

function failure(status: number | null, method = 'HEAD'): DetailedError {
  return {
    originalRequest: { getMethod: () => method },
    originalResponse: status === null ? null : { getStatus: () => status },
  } as unknown as DetailedError;
}

const shouldRetry = (status: number | null, method?: string) =>
  BUNNY_TUS_OPTIONS.onShouldRetry(failure(status, method));

describe('BUNNY_TUS_OPTIONS.onShouldRetry', () => {
  it('retries a dropped connection that got no response at all', () => {
    expect(shouldRetry(null)).toBe(true);
  });

  it('retries server errors', () => {
    expect(shouldRetry(500)).toBe(true);
    expect(shouldRetry(502)).toBe(true);
    expect(shouldRetry(503)).toBe(true);
  });

  it('retries a locked upload and a conflicting offset', () => {
    expect(shouldRetry(423)).toBe(true);
    expect(shouldRetry(409)).toBe(true);
  });

  it('retries a PATCH that Bunny answers 404, so a HEAD can find the upload already complete', () => {
    expect(shouldRetry(404, 'PATCH')).toBe(true);
  });

  it('gives up on any other client error', () => {
    expect(shouldRetry(400)).toBe(false);
    expect(shouldRetry(401)).toBe(false);
    expect(shouldRetry(404)).toBe(false);
  });
});

describe('pinToCreatedUpload', () => {
  function fakeUpload(onUploadUrlAvailable?: () => void) {
    return {
      options: { ...BUNNY_TUS_OPTIONS, onUploadUrlAvailable } as Upload['options'],
    } as Upload;
  }

  it('keeps the endpoint until the upload URL exists', () => {
    const upload = fakeUpload();
    pinToCreatedUpload(upload);

    expect(upload.options.endpoint).toBe(BUNNY_TUS_OPTIONS.endpoint);
  });

  it('drops the endpoint once the upload URL exists, so tus cannot create a second upload', () => {
    const upload = fakeUpload();
    pinToCreatedUpload(upload);

    upload.options.onUploadUrlAvailable?.();

    expect(upload.options.endpoint).toBeNull();
  });

  it('still calls a callback the caller set', () => {
    const callerCallback = vi.fn();
    const upload = fakeUpload(callerCallback);
    pinToCreatedUpload(upload);

    upload.options.onUploadUrlAvailable?.();

    expect(callerCallback).toHaveBeenCalledOnce();
  });
});
