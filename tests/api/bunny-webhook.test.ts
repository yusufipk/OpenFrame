import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { POST } from '@/app/api/bunny/webhook/route';
import { dropReviewCopy } from '@/lib/bunny-review-copy';
import { notifyBunnyReady } from '@/lib/bunny-ready';
import { apiRequest } from '../helpers/request';

vi.mock('@/lib/bunny-review-copy', () => ({ dropReviewCopy: vi.fn() }));
vi.mock('@/lib/bunny-ready', async (original) => ({
  ...(await original<typeof import('@/lib/bunny-ready')>()),
  notifyBunnyReady: vi.fn(),
}));
const body = (status: number, library = 42, live = false) =>
  JSON.stringify(
    { VideoLibraryId: library, VideoGuid: 'test-video', Status: status, IsLiveStreamWebhook: live },
    null,
    2
  );
function send(raw: string, signed = raw) {
  return POST(
    apiRequest('/api/bunny/webhook', {
      method: 'POST',
      rawBody: raw,
      headers: {
        'X-BunnyStream-Signature-Version': 'v1',
        'X-BunnyStream-Signature-Algorithm': 'hmac-sha256',
        'X-BunnyStream-Signature': createHmac('sha256', 'read-only').update(signed).digest('hex'),
      },
    })
  );
}

describe('Bunny webhook', () => {
  beforeEach(() => {
    vi.stubEnv('BUNNY_STREAM_READ_ONLY_KEY', 'read-only');
    vi.stubEnv('BUNNY_STREAM_LIBRARY_ID', '42');
  });
  afterEach(() => {
    vi.clearAllMocks();
  });
  it('rejects unsigned, altered and cross-library notifications', async () => {
    expect((await POST(apiRequest('/api/bunny/webhook', { rawBody: body(4) }))).status).toBe(401);
    expect((await send(body(4), body(2))).status).toBe(401);
    expect((await send(body(4, 43))).status).toBe(403);
    expect(notifyBunnyReady).not.toHaveBeenCalled();
    expect(dropReviewCopy).not.toHaveBeenCalled();
  });
  it('ignores live events and intermediate states and authenticates the exact bytes', async () => {
    for (const raw of [body(4, 42, true), body(2)]) expect((await send(raw)).status).toBe(200);
    expect(notifyBunnyReady).not.toHaveBeenCalled();
    expect((await send(body(4))).status).toBe(200);
    expect(notifyBunnyReady).toHaveBeenCalledExactlyOnceWith('test-video');
    expect(dropReviewCopy).not.toHaveBeenCalled();
    expect((await send(body(3))).status).toBe(200);
    expect(dropReviewCopy).toHaveBeenCalledExactlyOnceWith('test-video');
    expect(notifyBunnyReady).toHaveBeenCalledTimes(2);
  });
  it('refuses oversized or unconfigured callbacks', async () => {
    expect((await send(body(4) + ' '.repeat(16384))).status).toBe(400);
    vi.stubEnv('BUNNY_STREAM_READ_ONLY_KEY', '');
    expect((await send(body(4))).status).toBe(401);
    expect(notifyBunnyReady).not.toHaveBeenCalled();
  });
});
