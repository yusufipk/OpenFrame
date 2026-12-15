import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { apiErrors, successResponse } from '@/lib/api-response';
import { isBunnyVideoId } from '@/lib/bunny-cdn-token';
import { notifyBunnyReady } from '@/lib/bunny-review';

export async function POST(request: NextRequest) {
  const key = process.env.BUNNY_STREAM_READ_ONLY_KEY?.trim();
  const library =
    process.env.BUNNY_STREAM_LIBRARY_ID || process.env.NEXT_PUBLIC_BUNNY_STREAM_LIBRARY_ID;
  const signature = request.headers.get('x-bunnystream-signature') ?? '';
  if (
    !key ||
    !library ||
    !request.body ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    request.headers.get('x-bunnystream-signature-version') !== 'v1' ||
    request.headers.get('x-bunnystream-signature-algorithm') !== 'hmac-sha256'
  )
    return apiErrors.unauthorized();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 16384) {
        await reader.cancel();
        return apiErrors.badRequest();
      }
      chunks.push(value);
    }
    const raw = Buffer.concat(chunks);
    const digest = createHmac('sha256', key).update(raw).digest();
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), digest)) return apiErrors.unauthorized();
    const event = JSON.parse(raw.toString('utf8'));
    if (String(event?.VideoLibraryId) !== library) return apiErrors.forbidden();
    // The only effect is an idempotent probe of an already queued upload.
    // Replays cannot enqueue work or grant access to media.
    if (
      event.IsLiveStreamWebhook === false &&
      typeof event.VideoGuid === 'string' &&
      isBunnyVideoId(event.VideoGuid) &&
      (event.Status === 4 || event.Status === 3)
    ) {
      notifyBunnyReady(event.VideoGuid);
    }
    return successResponse({ received: true });
  } catch {
    return apiErrors.badRequest();
  }
}
