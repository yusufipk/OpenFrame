import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { isBunnyVideoId, signBunnyVideoFileUrl } from '@/lib/bunny-cdn-token';
import { cleanupBunnyStreamVideosBestEffort } from '@/lib/bunny-stream-cleanup';
import { logError } from '@/lib/logger';
import { UPLOAD_RESERVATION_PURPOSES } from '@/lib/storage-quota';

// A direct upload to Bunny never passes through this server, so the size the
// client declared when it opened the upload is the only figure the quota and the
// per-file ceiling were checked against. This module compares that figure with
// the file Bunny actually stored, and removes an upload that turned out larger.

const SIZE_READ_TIMEOUT_MS = 5000;
const REMOVAL_TIMEOUT_MS = 10000;

// Room for container overhead and rounding. A file that is honestly declared is
// byte-for-byte the declared size, so anything past this is not a rounding error.
const SIZE_SLACK_BYTES = BigInt(1024 * 1024);
const SIZE_SLACK_DIVISOR = BigInt(100);

export function exceedsDeclaredSize(actualBytes: bigint, declaredBytes: bigint): boolean {
  return actualBytes > declaredBytes + declaredBytes / SIZE_SLACK_DIVISOR + SIZE_SLACK_BYTES;
}

function parseByteCount(value: string | null): bigint | null {
  if (!value || !/^\d{1,18}$/.test(value.trim())) return null;
  return BigInt(value.trim());
}

/**
 * The size of the file Bunny stored for this video, or null when it cannot be
 * read with certainty (not uploaded yet, originals not kept, network trouble).
 * Null is never treated as a verdict by the callers.
 */
export async function readBunnyOriginalSize(videoId: string): Promise<bigint | null> {
  const url = signBunnyVideoFileUrl(videoId, 'original', { ttlSeconds: 120 });
  if (!url) return null;

  try {
    const head = await fetch(url, {
      method: 'HEAD',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(SIZE_READ_TIMEOUT_MS),
    });
    if (head.ok) return parseByteCount(head.headers.get('content-length'));
    if (head.status !== 405) return null;

    const ranged = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(SIZE_READ_TIMEOUT_MS),
    });
    await ranged.body?.cancel().catch(() => undefined);
    if (ranged.status !== 206) return null;
    const total = /\/(\d+)$/.exec(ranged.headers.get('content-range') ?? '');
    return total ? parseByteCount(total[1]) : null;
  } catch {
    return null;
  }
}

/** Records what an upload declared, at the moment Bunny hands out its video id. */
export async function recordBunnyUpload(input: {
  videoId: string;
  billedUserId: string;
  declaredSizeBytes: bigint;
  reservationId: string | null;
  /** The uploader cannot manage the video's assets. */
  outsider?: boolean;
}): Promise<boolean> {
  try {
    await db.bunnyUpload.create({ data: input });
    return true;
  } catch (error) {
    logError('Failed to record Bunny upload', error);
    return false;
  }
}

export interface BunnyUploadCheck {
  /**
   * `rejected`: the stored file is larger than declared and has been removed.
   * `unknown`: the stored file could not be measured, so nothing was decided.
   */
  verdict: 'ok' | 'unknown' | 'rejected';
  /** The measured size once Bunny has finished with the file, when it is below the declared one. */
  settledSizeBytes: bigint | null;
}

const UNTRACKED: BunnyUploadCheck = { verdict: 'ok', settledSizeBytes: null };

async function removeRejectedUpload(upload: {
  videoId: string;
  billedUserId: string;
  reservationId: string | null;
}): Promise<void> {
  if (upload.reservationId) {
    await db.uploadReservation.deleteMany({
      where: {
        id: upload.reservationId,
        billedUserId: upload.billedUserId,
        purpose: UPLOAD_RESERVATION_PURPOSES.BUNNY,
      },
    });
  }
  // A row attached before the file could be measured points at a video that is
  // being removed, so it stops counting towards anybody's storage. The removal
  // below goes ahead whether or not this could be written.
  try {
    await db.$transaction([
      db.videoVersion.updateMany({
        where: { providerId: 'bunny', videoId: upload.videoId },
        data: { sizeBytes: BigInt(0) },
      }),
      db.videoAsset.updateMany({
        where: { provider: 'BUNNY', providerVideoId: upload.videoId },
        data: { sizeBytes: BigInt(0) },
      }),
    ]);
  } catch (error) {
    logError('Failed to clear the size of rows on a rejected Bunny upload', error);
  }
  const cleanup = await cleanupBunnyStreamVideosBestEffort(
    [{ providerId: 'bunny', videoId: upload.videoId }],
    AbortSignal.timeout(REMOVAL_TIMEOUT_MS)
  );
  if (cleanup.failed > 0) {
    logError('Failed to remove an oversized Bunny upload', { videoId: upload.videoId });
  }
}

/**
 * Measures a tracked upload against its declared size.
 *
 * Called when an upload is attached to a video and again from every Bunny
 * webhook event, because a row can be attached before the bytes are sent. An
 * upload opened before this ledger existed has no row and is left alone.
 *
 * `finished` is passed once Bunny has stopped working on the file. Only then is a
 * smaller measured size trusted enough to replace the declared one on the rows
 * that bill it; mid-upload the declared size is what keeps the quota honest.
 */
export async function checkBunnyUpload(
  videoId: string,
  options: { fromWebhook?: boolean; finished?: boolean } = {}
): Promise<BunnyUploadCheck> {
  if (!isBunnyVideoId(videoId)) return UNTRACKED;

  const upload = await db.bunnyUpload.findUnique({ where: { videoId } });
  if (!upload) return UNTRACKED;

  if (upload.rejectedAt) {
    // Bunny only keeps sending events for a video that still exists, so an event
    // for a rejected upload means the earlier removal did not go through.
    if (options.fromWebhook) await removeRejectedUpload(upload);
    return { verdict: 'rejected', settledSizeBytes: null };
  }

  const settled =
    upload.settledSizeBytes !== null && upload.settledSizeBytes < upload.declaredSizeBytes
      ? upload.settledSizeBytes
      : null;

  const actualBytes = await readBunnyOriginalSize(videoId);
  if (actualBytes === null) return { verdict: 'unknown', settledSizeBytes: settled };

  if (exceedsDeclaredSize(actualBytes, upload.declaredSizeBytes)) {
    await db.bunnyUpload.updateMany({
      where: { videoId, rejectedAt: null },
      data: { rejectedAt: new Date() },
    });
    await removeRejectedUpload(upload);
    return { verdict: 'rejected', settledSizeBytes: null };
  }

  if (!options.finished || actualBytes >= upload.declaredSizeBytes) {
    return { verdict: 'ok', settledSizeBytes: settled };
  }

  // The file is smaller than declared. Rows still carrying the declared size are
  // brought down to it, so an inflated declaration does not bill the account for
  // bytes that never arrived.
  await db.$transaction([
    db.bunnyUpload.update({ where: { videoId }, data: { settledSizeBytes: actualBytes } }),
    db.videoVersion.updateMany({
      where: { providerId: 'bunny', videoId, sizeBytes: upload.declaredSizeBytes },
      data: { sizeBytes: actualBytes },
    }),
    db.videoAsset.updateMany({
      where: { provider: 'BUNNY', providerVideoId: videoId, sizeBytes: upload.declaredSizeBytes },
      data: { sizeBytes: actualBytes },
    }),
  ]);
  return { verdict: 'ok', settledSizeBytes: actualBytes };
}

/**
 * Removes a Bunny video whose upload could not be written down. Without a ledger
 * row nothing would ever compare its size with what was declared.
 */
export async function discardUnrecordedBunnyVideo(videoId: string): Promise<void> {
  const cleanup = await cleanupBunnyStreamVideosBestEffort(
    [{ providerId: 'bunny', videoId }],
    AbortSignal.timeout(REMOVAL_TIMEOUT_MS)
  );
  if (cleanup.failed > 0) {
    logError('Failed to remove a Bunny video with no upload record', { videoId });
  }
}

/** Thrown inside an attach transaction when the upload turned out to be rejected. */
export class BunnyUploadRejectedError extends Error {
  constructor() {
    super('Bunny upload rejected');
  }
}

/**
 * The last word on an upload's size, read inside the transaction that attaches it.
 *
 * `checkBunnyUpload` runs before that transaction, and a webhook can settle or
 * reject the same upload in between. Its changes to the rows that bill the upload
 * would then miss the row about to be written. Locking the ledger row makes the
 * two take turns. A verdict that came first is read here. One that comes after
 * waits for this transaction and then finds the new row among those it updates.
 */
export async function settleBunnySizeForAttach(
  tx: Prisma.TransactionClient,
  videoId: string,
  sizeBytes: bigint
): Promise<bigint> {
  const [upload] = await tx.$queryRaw<
    Array<{ rejectedAt: Date | null; settledSizeBytes: bigint | null }>
  >`
    SELECT "rejectedAt", "settledSizeBytes"
    FROM bunny_uploads
    WHERE "videoId" = ${videoId}
    FOR UPDATE
  `;
  if (!upload) return sizeBytes;
  if (upload.rejectedAt) throw new BunnyUploadRejectedError();
  return upload.settledSizeBytes !== null && upload.settledSizeBytes < sizeBytes
    ? upload.settledSizeBytes
    : sizeBytes;
}

export const BUNNY_UPLOAD_REJECTED_MESSAGE =
  'The uploaded file is larger than the size this upload was started with. Upload it again.';

/** The size an attach route should record: the declared one, or the measured one once settled. */
export function billableBunnySize(declaredBytes: bigint | null, check: BunnyUploadCheck): bigint {
  const declared = declaredBytes ?? BigInt(0);
  return check.settledSizeBytes !== null && check.settledSizeBytes < declared
    ? check.settledSizeBytes
    : declared;
}
