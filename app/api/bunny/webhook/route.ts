import { dropReviewCopy } from '@/lib/bunny-review-copy';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { apiErrors, successResponse } from '@/lib/api-response';
import { isBunnyVideoId } from '@/lib/bunny-cdn-token';
import { notifyBunnyReady, webhookConfig } from '@/lib/bunny-ready';

export async function POST(request: NextRequest) {
  const config = webhookConfig();
  const signature = request.headers.get('x-bunnystream-signature') ?? '';
  if (
    !config ||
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
    const digest = createHmac('sha256', config.key).update(raw).digest();
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), digest)) return apiErrors.unauthorized();
    const event = JSON.parse(raw.toString('utf8'));
    if (String(event?.VideoLibraryId) !== config.library) return apiErrors.forbidden();
    // A signed replay can only repeat the same wakeup and idempotent cleanup.
    if (
      event.IsLiveStreamWebhook === false &&
      typeof event.VideoGuid === 'string' &&
      isBunnyVideoId(event.VideoGuid) &&
      (event.Status === 4 || event.Status === 3)
    ) {
      notifyBunnyReady(event.VideoGuid);
      if (event.Status === 3) await dropReviewCopy(event.VideoGuid);
    }
    return successResponse({ received: true });
  } catch {
    return apiErrors.badRequest();
  }
}
