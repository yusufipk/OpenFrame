import { getSession, withApiToken } from '@/lib/api-tokens';
import { checkUploadDestination } from '@/lib/content-access';
import { contentId, contentTransaction } from '@/lib/content-mutations';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { apiErrors, successResponse, withCacheControl } from '@/lib/api-response';
import { rateLimit } from '@/lib/rate-limit';
import crypto from 'crypto';
import { cleanupBunnyStreamVideos } from '@/lib/bunny-stream-cleanup';
import {
  BUNNY_UPLOAD_TTL_SECONDS,
  createBunnyUploadToken,
  readBunnyUploadGrant,
} from '@/lib/bunny-upload-token';
import { createReviewPut, dropReviewCopy } from '@/lib/bunny-review-copy';
import { REVIEW_MIN_BYTES, REVIEW_JOB_MS } from '@/lib/review-copy';
import { isBunnyUploadsEnabled, hasR2Config } from '@/lib/feature-flags';
import { canonicalBunnyThumbnailUrl } from '@/lib/bunny-cdn-token';
import { logError } from '@/lib/logger';
import {
  enforceStorageQuota,
  getMaxVideoUploadBytesForUser,
  releaseStorageReservation,
  reserveStorageQuota,
  UPLOAD_RESERVATION_PURPOSES,
} from '@/lib/storage-quota';
import { parseDeclaredUploadSize } from '@/lib/upload-size';

type RouteParams = { params: Promise<{ projectId: string }> };

// The reservation is what makes concurrent uploads visible to each other, so it
// has to stay until the bytes it stands for are counted when the upload is
// saved. It lives exactly as long as the signature and grant that let it finish.
const BUNNY_RESERVATION_TTL_MS = BUNNY_UPLOAD_TTL_SECONDS * 1000;

async function getProjectWithEditAccess(
  projectId: string,
  userId: string,
  folderId: string | null = null,
  targetVideoId: string | null = null
) {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      name: true,
      ownerId: true,
      workspaceId: true,
      visibility: true,
      workspace: { select: { ownerId: true } },
    },
  });

  if (!project) return null;

  const access = await checkUploadDestination(projectId, folderId, targetVideoId, userId);
  const canEdit = access?.canEdit;

  if (!canEdit) return null;

  return project;
}

// POST /api/projects/[projectId]/videos/bunny-init
async function handlePost(request: NextRequest, { params }: RouteParams) {
  try {
    const limited = await rateLimit(request, 'mutate');
    if (limited) return limited;

    const session = await getSession();
    const { projectId } = await params;

    if (!session?.user?.id) {
      return apiErrors.unauthorized();
    }

    const body = await request.json().catch(() => null);
    if (body?.previewSizeBytes !== undefined) {
      const { videoId, uploadToken, previewSizeBytes } = body;
      if (
        typeof videoId !== 'string' ||
        typeof uploadToken !== 'string' ||
        !isBunnyUploadsEnabled()
      )
        return apiErrors.forbidden();
      const grant = readBunnyUploadGrant(uploadToken, {
        userId: session.user.id,
        projectId,
        videoId,
      });
      if (!grant?.declaredSizeBytes || grant.declaredSizeBytes <= BigInt(REVIEW_MIN_BYTES))
        return apiErrors.forbidden();
      const editable = await getProjectWithEditAccess(
        projectId,
        session.user.id,
        grant.folderId,
        grant.targetVideoId
      );
      if (!editable) return apiErrors.forbidden();
      // A cancelled upload still has a valid signature. On metered hosts the
      // reservation is released on cancel, so it must still exist to mint a URL.
      // Saving removes the hold and creates the version in one commit. If
      // the hold is already gone, the subsequent read must see the new row.
      const active = grant.reservationId
        ? await db.uploadReservation.findFirst({
            where: {
              id: grant.reservationId,
              billedUserId: editable.workspace.ownerId,
              purpose: UPLOAD_RESERVATION_PURPOSES.BUNNY,
              expiresAt: { gt: new Date() },
            },
            select: { id: true },
          })
        : true;
      const attached = await db.videoVersion.findFirst({
        where: { providerId: 'bunny', videoId },
        select: {
          reviewCopyRequested: true,
          uploadedById: true,
          createdAt: true,
          sizeBytes: true,
          video: { select: { id: true, projectId: true, folderId: true } },
        },
      });
      // The upload can finish before the browser encoder. Keep that upload's
      // short write window bound to its original editor and destination.
      if (
        attached
          ? !attached.reviewCopyRequested ||
            attached.uploadedById !== session.user.id ||
            attached.sizeBytes !== grant.declaredSizeBytes ||
            attached.video.projectId !== projectId ||
            (grant.targetVideoId
              ? attached.video.id !== grant.targetVideoId
              : attached.video.folderId !== grant.folderId) ||
            Date.now() - attached.createdAt.getTime() >= REVIEW_JOB_MS
          : !active
      )
        return apiErrors.conflict('Upload no longer pending');
      const presignedPutUrl = await createReviewPut(videoId, previewSizeBytes);
      if (!presignedPutUrl) return apiErrors.badRequest('Invalid preview upload');
      return withCacheControl(successResponse({ presignedPutUrl }), 'private, no-store');
    }
    const folderId = contentId(body?.folderId);
    const targetVideoId = contentId(body?.targetVideoId);
    const project = await getProjectWithEditAccess(
      projectId,
      session.user.id,
      folderId,
      targetVideoId
    );
    if (!project) {
      return apiErrors.forbidden('Access denied');
    }

    const title = typeof body?.title === 'string' ? body.title.trim() : '';

    if (!title) {
      return apiErrors.badRequest('Title is required');
    }

    if (!isBunnyUploadsEnabled()) {
      return apiErrors.badRequest('Bunny direct uploads are disabled by this host');
    }

    // The size the client says it is about to upload. It is a claim, not proof,
    // and the bytes never pass through us to be checked: they go straight to
    // Bunny, whose own reporting is what eventually settles the account. What
    // the claim buys is the two things asking for zero bytes could not. An
    // upload that plainly does not fit is refused before it starts instead of
    // halfway through, and the reservation written below makes concurrent
    // uploads visible to each other, where previously every request in the same
    // two-minute window read the same stale total and every one of them passed.
    const billedUserId = project.workspace.ownerId;
    const declaredSize = parseDeclaredUploadSize(
      body?.sizeBytes,
      await getMaxVideoUploadBytesForUser(billedUserId)
    );
    if ('error' in declaredSize) {
      return apiErrors.badRequest(declaredSize.error);
    }

    const offerCopy =
      hasR2Config() &&
      declaredSize.sizeBytes > BigInt(REVIEW_MIN_BYTES) &&
      (
        await db.user.findUnique({
          where: { id: session.user.id },
          select: { askForReviewCopy: true },
        })
      )?.askForReviewCopy;
    const quotaError = await enforceStorageQuota(
      billedUserId,
      declaredSize.sizeBytes,
      session.user.id
    );
    if (quotaError) return quotaError;

    const reserveResult = await reserveStorageQuota(
      billedUserId,
      declaredSize.sizeBytes,
      UPLOAD_RESERVATION_PURPOSES.BUNNY,
      BUNNY_RESERVATION_TTL_MS,
      session.user.id
    );
    if ('error' in reserveResult) return reserveResult.error;
    const { reservationId } = reserveResult;

    const apiKey = process.env.BUNNY_STREAM_API_KEY;
    const libraryId =
      process.env.BUNNY_STREAM_LIBRARY_ID || process.env.NEXT_PUBLIC_BUNNY_STREAM_LIBRARY_ID;

    if (!apiKey || !libraryId) {
      await releaseStorageReservation(
        reservationId,
        billedUserId,
        UPLOAD_RESERVATION_PURPOSES.BUNNY
      );
      return apiErrors.internalError('Bunny Stream is not configured correctly');
    }

    // 1. Create video object in Bunny Stream
    const bunnyRes = await fetch(`https://video.bunnycdn.com/library/${libraryId}/videos`, {
      method: 'POST',
      headers: {
        AccessKey: apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ title }),
    });

    if (!bunnyRes.ok) {
      await releaseStorageReservation(
        reservationId,
        billedUserId,
        UPLOAD_RESERVATION_PURPOSES.BUNNY
      );
      logError('Failed to create Bunny Stream video', await bunnyRes.text());
      return apiErrors.internalError('Failed to initialize video upload with provider');
    }

    const bunnyVideo = await bunnyRes.json();
    const videoId = bunnyVideo.guid;
    if (typeof videoId !== 'string' || videoId.length === 0) {
      await releaseStorageReservation(
        reservationId,
        billedUserId,
        UPLOAD_RESERVATION_PURPOSES.BUNNY
      );
      return apiErrors.internalError('Upload provider did not return a valid video identifier');
    }

    // 2. Generate TUS upload signature
    const expirationTime = Math.floor(Date.now() / 1000) + BUNNY_UPLOAD_TTL_SECONDS;

    // SHA256(library_id + api_key + expiration_time + video_id)
    const hash = crypto.createHash('sha256');
    hash.update(libraryId + apiKey + expirationTime + videoId);
    const signature = hash.digest('hex');
    const uploadToken = createBunnyUploadToken(
      {
        folderId,
        targetVideoId,
        userId: session.user.id,
        projectId,
        videoId,
        reservationId,
        declaredSizeBytes: declaredSize.sizeBytes,
      },
      BUNNY_UPLOAD_TTL_SECONDS
    );

    // The two URLs a client passes back when it adds the version, handed over
    // ready-made so a script does not need to know the CDN hostname. The routes that
    // create the version derive the stored thumbnail themselves and ignore this one.
    const response = successResponse({
      videoId,
      libraryId,
      signature,
      expirationTime,
      uploadToken,
      ...(offerCopy && { reviewCopyAvailable: true }),
      videoUrl: `https://iframe.mediadelivery.net/embed/${libraryId}/${videoId}`,
      thumbnailUrl: canonicalBunnyThumbnailUrl(videoId),
    });

    return withCacheControl(response, 'private, no-store');
  } catch (error) {
    logError('Error initializing Bunny upload:', error);
    return apiErrors.internalError('Failed to initialize upload');
  }
}

// DELETE /api/projects/[projectId]/videos/bunny-init
// Best-effort cleanup for interrupted uploads before a DB row is created.
async function handleDelete(request: NextRequest, { params }: RouteParams) {
  try {
    const limited = await rateLimit(request, 'mutate');
    if (limited) return limited;

    const session = await getSession();
    const { projectId } = await params;

    if (!session?.user?.id) {
      return apiErrors.unauthorized();
    }

    const project = await db.project.findUnique({
      where: { id: projectId },
      select: { workspace: { select: { ownerId: true } } },
    });
    if (!project) {
      return apiErrors.forbidden('Access denied');
    }

    const body = await request.json().catch(() => null);
    const videoId = typeof body?.videoId === 'string' ? body.videoId.trim() : '';
    const uploadToken = typeof body?.uploadToken === 'string' ? body.uploadToken.trim() : '';

    if (!videoId || !uploadToken) {
      return apiErrors.badRequest('videoId and uploadToken are required');
    }

    const grant = readBunnyUploadGrant(uploadToken, {
      userId: session.user.id,
      projectId,
      videoId,
    });
    if (!grant) {
      return apiErrors.forbidden('Invalid Bunny upload token');
    }

    const cleaned = await contentTransaction([projectId], async (tx) => {
      // A signed uploader can abandon pending media after losing content access,
      // but cannot delete media that has already been attached to a video.
      const [versions, assets] = await Promise.all([
        tx.videoVersion.count({ where: { providerId: 'bunny', videoId } }),
        tx.videoAsset.count({ where: { provider: 'BUNNY', providerVideoId: videoId } }),
      ]);
      const attached = versions + assets;
      if (attached) return false;

      // Giving the quota back here rather than waiting for the reservation to
      // lapse: an abandoned upload that keeps holding gigabytes for six hours is
      // most of a trial's whole allowance, and the account has nothing to show for
      // it. Safe to do on a caller's say-so only because the reservation id rides
      // inside the signed token next to this video id, so releasing it costs the
      // caller the video it belongs to.
      await releaseStorageReservation(
        grant.reservationId,
        project.workspace.ownerId,
        UPLOAD_RESERVATION_PURPOSES.BUNNY
      );

      await cleanupBunnyStreamVideos(
        [{ providerId: 'bunny', videoId }],
        AbortSignal.timeout(10000)
      );
      return true;
    });
    if (!cleaned) return apiErrors.conflict('This upload has already been attached');

    if (grant.declaredSizeBytes && grant.declaredSizeBytes > BigInt(REVIEW_MIN_BYTES))
      await dropReviewCopy(videoId);
    const response = successResponse({ message: 'Pending upload cleaned up' });
    return withCacheControl(response, 'private, no-store');
  } catch (error) {
    logError('Error cleaning up pending Bunny upload:', error);
    return apiErrors.internalError('Failed to cleanup pending upload');
  }
}

export const POST = withApiToken('upload', handlePost);
export const DELETE = withApiToken('upload', handleDelete);
