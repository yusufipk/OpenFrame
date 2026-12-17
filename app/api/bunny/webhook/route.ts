import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { apiErrors, successResponse } from '@/lib/api-response';
import { isBunnyVideoId } from '@/lib/bunny-cdn-token';
import { notifyBunnyReady, webhookConfig } from '@/lib/bunny-ready';
import { checkBunnyUpload } from '@/lib/bunny-upload-size';
import { logError } from '@/lib/logger';

// Bunny's webhook status codes: 0 queued, 1 processing, 2 encoding, 3 finished,
// 4 one resolution finished, 5 failed. Higher codes are about presigned uploads
// and captions, which say nothing about the stored file.
const BUNNY_STATUS_FINISHED = 3;
const BUNNY_STATUS_RESOLUTION_FINISHED = 4;
const BUNNY_STATUS_FAILED = 5;
const SIZE_CHECK_STATUSES = new Set([0, 1, 2, 3, 4, 5]);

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
  let guid: string;
  let status: number | null;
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
    if (
      event.IsLiveStreamWebhook !== false ||
      typeof event.VideoGuid !== 'string' ||
      !isBunnyVideoId(event.VideoGuid)
    ) {
      return successResponse({ received: true });
    }
    guid = event.VideoGuid;
    status = typeof event.Status === 'number' ? event.Status : null;
  } catch {
    return apiErrors.badRequest();
  }

  // Every event for an upload this server opened is a chance to measure the
  // stored file against the size it was admitted on. A failure here must not
  // turn into a retry storm from Bunny, so it is logged and the event accepted.
  let removed = false;
  if (status !== null && SIZE_CHECK_STATUSES.has(status)) {
    try {
      const check = await checkBunnyUpload(guid, {
        fromWebhook: true,
        finished: status === BUNNY_STATUS_FINISHED || status === BUNNY_STATUS_FAILED,
      });
      removed = check.verdict === 'rejected';
    } catch (error) {
      logError('Bunny upload size check failed', error);
    }
  }

  // A signed replay can only repeat the same wakeup.
  if (
    !removed &&
    (status === BUNNY_STATUS_RESOLUTION_FINISHED || status === BUNNY_STATUS_FINISHED)
  ) {
    notifyBunnyReady(guid);
  }
  return successResponse({ received: true });
}
