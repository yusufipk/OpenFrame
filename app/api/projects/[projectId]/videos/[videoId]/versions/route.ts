import { announceUploadComments } from '@/lib/upload-comment-events';
import { parseUploadComments } from '@/lib/upload-comments';
import { apiTokenScopeRefusal, getSession, withApiToken } from '@/lib/api-tokens';
import { contentTransaction, ContentError } from '@/lib/content-mutations';
import { checkVideoAccess } from '@/lib/content-access';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { validateUrl, validateOptionalUrlOrAppPath } from '@/lib/validation';
import { rateLimit } from '@/lib/rate-limit';
import { notifyProjectTeam } from '@/lib/notifications';
import { apiErrors, successResponse, withCacheControl } from '@/lib/api-response';
import {
  canonicalBunnyThumbnailUrl,
  isBunnyCdnUrl,
  withSignedThumbnail,
} from '@/lib/bunny-cdn-token';
import { readBunnyUploadGrant } from '@/lib/bunny-upload-token';
import {
  BUNNY_UPLOAD_REJECTED_MESSAGE,
  BunnyUploadRejectedError,
  billableBunnySize,
  checkBunnyUpload,
  settleBunnySizeForAttach,
} from '@/lib/bunny-upload-size';
import { finalizeR2VideoUpload } from '@/lib/r2-video-finalize';
import { UPLOAD_RESERVATION_PURPOSES } from '@/lib/storage-quota';
import { logError } from '@/lib/logger';
import { countCommentsByVersion } from '@/lib/version-counts';
import { recordAccountActivity } from '@/lib/analytics/record';

type RouteParams = { params: Promise<{ projectId: string; videoId: string }> };

// GET /api/projects/[projectId]/videos/[videoId]/versions
async function handleGet(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getSession();
    const { projectId, videoId } = await params;

    const video = await db.video.findFirst({
      where: { id: videoId, projectId },
      include: {
        project: true,
      },
    });

    if (!video) {
      return apiErrors.notFound('Video');
    }

    const access = await checkVideoAccess(video.id, session?.user?.id);
    if (!access.hasAccess) {
      return apiErrors.forbidden('Access denied');
    }

    const versions = await db.videoVersion.findMany({
      where: { videoParentId: videoId },
      orderBy: { versionNumber: 'desc' },
      // Readable by anyone with view access, who does not need to know who uploaded.
      omit: { uploadedById: true },
    });
    const commentCounts = await countCommentsByVersion(versions.map((version) => version.id));

    const response = successResponse({
      versions: versions.map((version) => ({
        ...withSignedThumbnail(version),
        _count: { comments: commentCounts.get(version.id) ?? 0 },
      })),
    });
    return withCacheControl(response, 'private, no-store');
  } catch (error) {
    logError('Error fetching versions:', error);
    return apiErrors.internalError('Failed to fetch versions');
  }
}

// POST /api/projects/[projectId]/videos/[videoId]/versions - Add a new version
async function handlePost(request: NextRequest, { params }: RouteParams) {
  try {
    const limited = await rateLimit(request, 'create-version');
    if (limited) return limited;

    const session = await getSession();
    const { projectId, videoId } = await params;

    if (!session?.user?.id) {
      return apiErrors.unauthorized();
    }

    const video = await db.video.findFirst({
      where: { id: videoId, projectId },
      include: {
        // The workspace owner comes along because they are the account the
        // upload is billed to, and the Bunny reservation released below is held
        // against them rather than against whoever is adding the version.
        project: { include: { workspace: { select: { ownerId: true } } } },
        versions: { orderBy: { versionNumber: 'desc' }, take: 1 },
      },
    });

    if (!video) {
      return apiErrors.notFound('Video');
    }

    const access = await checkVideoAccess(video.id, session.user.id);
    if (!access.canEdit) {
      return apiErrors.forbidden('Access denied');
    }
    if (video.mediaType === 'IMAGE') {
      return apiErrors.badRequest('Use the image upload endpoint for image versions');
    }

    const body = await request.json();
    const {
      videoUrl,
      providerId,
      providerVideoId,
      versionLabel,
      thumbnailUrl,
      duration,
      setActive,
      uploadToken,
      objectKey,
    } = body;

    if (!videoUrl) {
      return apiErrors.badRequest('Video URL is required');
    }

    if (versionLabel !== undefined && versionLabel !== null) {
      if (typeof versionLabel !== 'string') {
        return apiErrors.badRequest('Version label must be a string');
      }
      if (versionLabel.trim().length > 100) {
        return apiErrors.badRequest('Version label must be 100 characters or fewer');
      }
    }

    const normalizedProviderIdEarly =
      typeof providerId === 'string' && providerId.trim()
        ? providerId.trim().toLowerCase()
        : 'youtube';

    if (normalizedProviderIdEarly === 'r2-image') {
      return apiErrors.badRequest('Use the image upload endpoint for image versions');
    }

    if (normalizedProviderIdEarly === 'r2') {
      if (!videoUrl.startsWith('/api/upload/video/')) {
        return apiErrors.badRequest('Video URL must be a valid upload path');
      }
    } else {
      const videoUrlError = validateUrl(videoUrl, 'Video URL');
      if (videoUrlError) {
        return apiErrors.badRequest(videoUrlError);
      }
    }

    // An R2 upload sends back the thumbnail path its session handed out, and the
    // row is written from the session, not from this value. For every other
    // provider the value is stored, so it has to be an outside URL.
    const thumbnailUrlError = validateOptionalUrlOrAppPath(thumbnailUrl, 'Thumbnail URL', {
      allowUploadPaths: normalizedProviderIdEarly === 'r2',
    });
    if (thumbnailUrlError) {
      return apiErrors.badRequest(thumbnailUrlError);
    }
    // Only a Bunny row may point at the pull zone, and the server writes that URL
    // itself. Anything else there would be a path for the thumbnail signer to sign.
    if (normalizedProviderIdEarly !== 'bunny' && isBunnyCdnUrl(thumbnailUrl)) {
      return apiErrors.badRequest('Thumbnail URL must not point at the video CDN');
    }

    const normalizedProviderId =
      typeof providerId === 'string' && providerId.trim()
        ? providerId.trim().toLowerCase()
        : 'youtube';
    const normalizedProviderVideoId =
      typeof providerVideoId === 'string' ? providerVideoId.trim() : '';
    const normalizedUploadToken = typeof uploadToken === 'string' ? uploadToken.trim() : '';

    if (body.uploadComments !== undefined) {
      const refusal = apiTokenScopeRefusal('comments:write');
      if (refusal) return refusal;
      if (normalizedProviderId !== 'bunny' && normalizedProviderId !== 'r2')
        return apiErrors.badRequest('Upload comments require a direct video upload');
    }
    const tags =
      Array.isArray(body.uploadComments) && body.uploadComments.length
        ? await db.commentTag.findMany({ where: { projectId }, select: { id: true } })
        : [];
    const initialComments = parseUploadComments(
      body.uploadComments,
      session.user.id,
      new Set(tags.map((tag) => tag.id))
    );
    if (!initialComments) return apiErrors.badRequest('Invalid upload comments');

    let versionSizeBytes = BigInt(0);
    let bunnyReservation: string | null = null;
    let persistedProviderVideoId = normalizedProviderVideoId;
    let finalizedR2Session: {
      sessionId: string;
      reservationId: string | null;
      billedUserId: string;
      thumbnailProxyUrl: string;
    } | null = null;

    if (normalizedProviderId === 'bunny') {
      if (!normalizedProviderVideoId || !normalizedUploadToken) {
        return apiErrors.badRequest('Bunny uploads must include providerVideoId and uploadToken');
      }

      const grant = readBunnyUploadGrant(normalizedUploadToken, {
        userId: session.user.id,
        projectId,
        videoId: normalizedProviderVideoId,
      });
      if (!grant) {
        return apiErrors.forbidden('Invalid Bunny upload token');
      }

      // The size the upload was admitted on, written down here so the account is
      // charged for it from this moment. Bunny reports nothing at all until it
      // has finished encoding, which for a half-hour video is the better part of
      // an hour, and until this row existed those bytes were simply invisible:
      // the uploader's own storage page read zero and the next upload was
      // measured against a total that ignored the one before it.
      if (grant.targetVideoId && grant.targetVideoId !== videoId)
        return apiErrors.forbidden('Upload belongs to another video');
      const sizeCheck = await checkBunnyUpload(normalizedProviderVideoId);
      if (sizeCheck.verdict === 'rejected') {
        return apiErrors.badRequest(BUNNY_UPLOAD_REJECTED_MESSAGE);
      }
      versionSizeBytes = billableBunnySize(grant.declaredSizeBytes, sizeCheck);
      bunnyReservation = grant.reservationId;
    } else if (normalizedProviderId === 'r2') {
      const normalizedObjectKey = typeof objectKey === 'string' ? objectKey.trim() : '';
      if (!normalizedObjectKey || !normalizedUploadToken) {
        return apiErrors.badRequest('R2 uploads must include objectKey and uploadToken');
      }

      const finalizeResult = await finalizeR2VideoUpload({
        userId: session.user.id,
        projectId,
        videoUrl,
        objectKey: normalizedObjectKey,
        uploadToken: normalizedUploadToken,
      });
      if (!finalizeResult.ok) {
        if (finalizeResult.status === 403) {
          return apiErrors.forbidden(finalizeResult.error);
        }
        return apiErrors.badRequest(finalizeResult.error);
      }

      const savedTarget = await db.videoUploadSession.findUnique({
        where: { id: finalizeResult.sessionId },
        select: { targetVideoId: true },
      });
      if (savedTarget?.targetVideoId && savedTarget.targetVideoId !== videoId)
        return apiErrors.forbidden('Upload belongs to another video');
      versionSizeBytes = finalizeResult.sizeBytes;
      persistedProviderVideoId = normalizedObjectKey;
      finalizedR2Session = {
        sessionId: finalizeResult.sessionId,
        reservationId: finalizeResult.reservationId,
        billedUserId: finalizeResult.billedUserId,
        thumbnailProxyUrl: finalizeResult.thumbnailProxyUrl,
      };
    }

    const nextVersionNumber = (video.versions[0]?.versionNumber || 0) + 1;

    // Use transaction to handle active flag
    const version = await contentTransaction([projectId], async (tx) => {
      const current = await checkVideoAccess(videoId, session.user.id, tx);
      if (!current.canEdit || current.video?.projectId !== projectId)
        throw new ContentError(403, 'Video access changed during upload');
      // If setActive, deactivate all other versions
      if (setActive) {
        await tx.videoVersion.updateMany({
          where: { videoParentId: videoId },
          data: { isActive: false },
        });
      }

      if (finalizedR2Session) {
        const consumed = await tx.videoUploadSession.updateMany({
          where: {
            id: finalizedR2Session.sessionId,
            status: 'INITIATED',
            userId: session.user.id,
            projectId,
            objectKey: persistedProviderVideoId,
          },
          data: {
            status: 'FINALIZED',
            consumedAt: new Date(),
          },
        });
        if (consumed.count !== 1) {
          throw new Error('Upload session already consumed');
        }
        if (finalizedR2Session.reservationId) {
          await tx.uploadReservation.deleteMany({
            where: {
              id: finalizedR2Session.reservationId,
              billedUserId: finalizedR2Session.billedUserId,
              purpose: UPLOAD_RESERVATION_PURPOSES.R2_VIDEO,
            },
          });
        }
      }

      // Handed over in the same transaction that records the size, so the bytes
      // are never counted twice and never counted zero times.
      if (normalizedProviderId === 'bunny') {
        versionSizeBytes = await settleBunnySizeForAttach(
          tx,
          normalizedProviderVideoId,
          versionSizeBytes
        );
      }
      if (bunnyReservation) {
        await tx.uploadReservation.deleteMany({
          where: {
            id: bunnyReservation,
            billedUserId: video.project.workspace.ownerId,
            purpose: UPLOAD_RESERVATION_PURPOSES.BUNNY,
          },
        });
      }

      return tx.videoVersion.create({
        data: {
          versionNumber: nextVersionNumber,
          versionLabel: versionLabel?.trim() || null,
          providerId: normalizedProviderId,
          videoId: persistedProviderVideoId,
          originalUrl: videoUrl,
          title: versionLabel?.trim() || `Version ${nextVersionNumber}`,
          // A Bunny thumbnail is derived here rather than taken from the client,
          // so the stored URL is always the unsigned canonical one.
          thumbnailUrl:
            normalizedProviderId === 'r2'
              ? (finalizedR2Session?.thumbnailProxyUrl ?? '/placeholder-video-thumbnail.png')
              : normalizedProviderId === 'bunny'
                ? canonicalBunnyThumbnailUrl(persistedProviderVideoId)
                : thumbnailUrl || null,
          duration: duration || null,
          sizeBytes: versionSizeBytes,
          isActive: setActive ?? false,
          videoParentId: videoId,
          // The caller, or the owner of the API token the request came in on.
          uploadedById: session.user.id,
          ...initialComments,
        },
        include: {
          _count: { select: { comments: true } },
        },
      });
    });

    if (initialComments.comments)
      await announceUploadComments(
        initialComments.comments.createMany.data,
        version.id,
        video,
        video.project,
        { id: session.user.id, name: session.user.name }
      ).catch((err) => logError('Failed to announce upload comments', err));

    // Notify everyone who can see the video (fire-and-forget, skips the uploader)
    const baseUrl = process.env.NEXTAUTH_URL || '';
    notifyProjectTeam({ projectId, videoId }, session.user.id, {
      type: 'new_version',
      projectName: video.project.name,
      videoTitle: video.title,
      versionLabel: version.versionLabel || `Version ${version.versionNumber}`,
      addedBy: session.user.name || 'A team member',
      url: `${baseUrl}/watch/${video.id}`,
    }).catch((err) => logError('Notification failed:', err));

    await recordAccountActivity({
      name: 'VERSION_ADDED',
      accountId: video.project.workspace.ownerId,
      actorId: session.user.id,
    });

    const response = successResponse(withSignedThumbnail(version), 201);
    return withCacheControl(response, 'private, no-store');
  } catch (error) {
    if (error instanceof ContentError) return apiErrors.forbidden(error.message);
    if (error instanceof BunnyUploadRejectedError) {
      return apiErrors.badRequest(BUNNY_UPLOAD_REJECTED_MESSAGE);
    }
    logError('Error creating version:', error);
    return apiErrors.internalError('Failed to create version');
  }
}

export const GET = withApiToken('read', handleGet);
export const POST = withApiToken('upload', handlePost);
