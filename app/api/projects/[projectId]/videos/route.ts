import { announceUploadComments } from '@/lib/upload-comment-events';
import { parseUploadComments } from '@/lib/upload-comments';
import { apiTokenScopeRefusal, getSession, withApiToken } from '@/lib/api-tokens';
import { visibleVideoWhere, checkFolderAccess } from '@/lib/content-access';
import { contentId, contentTransaction, ContentError } from '@/lib/content-mutations';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { validateUrl, validateOptionalUrlOrAppPath } from '@/lib/validation';
import { rateLimit } from '@/lib/rate-limit';
import { notifyProjectTeam } from '@/lib/notifications';
import { apiErrors, successResponse, withCacheControl } from '@/lib/api-response';
import { readBunnyUploadGrant } from '@/lib/bunny-upload-token';
import {
  BUNNY_UPLOAD_REJECTED_MESSAGE,
  BunnyUploadRejectedError,
  billableBunnySize,
  checkBunnyUpload,
  settleBunnySizeForAttach,
} from '@/lib/bunny-upload-size';
import {
  canonicalBunnyThumbnailUrl,
  isBunnyCdnUrl,
  withSignedThumbnail,
} from '@/lib/bunny-cdn-token';
import { finalizeR2VideoUpload } from '@/lib/r2-video-finalize';
import { UPLOAD_RESERVATION_PURPOSES } from '@/lib/storage-quota';
import { logError } from '@/lib/logger';
import { countCommentsByVersion, countVersionsByVideo } from '@/lib/version-counts';
import { eventKey, recordEvent } from '@/lib/analytics/record';

type RouteParams = { params: Promise<{ projectId: string }> };

// GET /api/projects/[projectId]/videos - List all videos in a project
async function handleGet(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getSession();
    const { projectId } = await params;

    // Check project exists and user has access
    const project = await db.project.findUnique({
      where: { id: projectId },
      select: { id: true, ownerId: true, workspaceId: true, visibility: true },
    });

    if (!project) {
      return apiErrors.notFound('Project');
    }

    const folderId = contentId(request.nextUrl.searchParams.get('folderId'));
    const access = await checkFolderAccess(projectId, folderId, session?.user?.id);
    if (!access?.hasAccess) {
      return apiErrors.forbidden('Access denied');
    }

    const videos = await db.video.findMany({
      where: {
        projectId,
        AND: visibleVideoWhere(session?.user?.id),
        ...(request.nextUrl.searchParams.has('folderId') ? { folderId } : {}),
      },
      orderBy: { position: 'asc' },
      include: {
        versions: {
          where: { isActive: true },
          orderBy: { versionNumber: 'desc' },
          take: 1,
          select: {
            id: true,
            thumbnailUrl: true,
            providerId: true,
            videoId: true,
            duration: true,
            versionNumber: true,
          },
        },
      },
    });

    const [commentCounts, versionCounts] = await Promise.all([
      countCommentsByVersion(
        videos.flatMap((video) => video.versions.map((version) => version.id))
      ),
      countVersionsByVideo(videos.map((video) => video.id)),
    ]);
    const response = successResponse({
      videos: videos.map((video) => ({
        ...video,
        versions: video.versions.map((version) => ({
          ...withSignedThumbnail(version),
          _count: { comments: commentCounts.get(version.id) ?? 0 },
        })),
        _count: { versions: versionCounts.get(video.id) ?? 0 },
      })),
    });
    return withCacheControl(response, 'private, no-store');
  } catch (error) {
    logError('Error fetching videos:', error);
    return apiErrors.internalError('Failed to fetch videos');
  }
}

// POST /api/projects/[projectId]/videos - Add a new video to the project
async function handlePost(request: NextRequest, { params }: RouteParams) {
  try {
    const limited = await rateLimit(request, 'create-video');
    if (limited) return limited;

    const session = await getSession();
    const { projectId } = await params;

    if (!session?.user?.id) {
      return apiErrors.unauthorized();
    }

    // Check project access (must be owner, project admin, or workspace admin)
    const project = await db.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        name: true,
        ownerId: true,
        workspaceId: true,
        visibility: true,
        // The billed account, which is who the Bunny reservation is held against.
        workspace: { select: { ownerId: true } },
      },
    });

    if (!project) {
      return apiErrors.notFound('Project');
    }

    const body = await request.json();
    const folderId = contentId(body.folderId);
    const access = await checkFolderAccess(projectId, folderId, session.user.id);
    if (!access?.canEdit) {
      return apiErrors.forbidden('Access denied');
    }

    const {
      title,
      description,
      videoUrl,
      providerId,
      videoId,
      thumbnailUrl,
      duration,
      uploadToken,
      objectKey,
    } = body;

    if (!title || !videoUrl) {
      return apiErrors.badRequest('Title and video URL are required');
    }
    if (typeof title !== 'string' || title.trim().length > 200) {
      return apiErrors.badRequest('Title must be 200 characters or less');
    }
    if (
      description !== undefined &&
      description !== null &&
      (typeof description !== 'string' || description.length > 5000)
    ) {
      return apiErrors.badRequest('Description must be 5000 characters or less');
    }

    const normalizedProviderIdEarly =
      typeof providerId === 'string' && providerId.trim()
        ? providerId.trim().toLowerCase()
        : 'youtube';

    if (normalizedProviderIdEarly === 'r2-image') {
      return apiErrors.badRequest('Use the image upload endpoint for image reviews');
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
    const normalizedVideoId = typeof videoId === 'string' ? videoId.trim() : '';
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
    let finalizedR2Session: {
      sessionId: string;
      reservationId: string | null;
      billedUserId: string;
      thumbnailProxyUrl: string;
    } | null = null;

    if (normalizedProviderId === 'bunny') {
      if (!normalizedVideoId || !normalizedUploadToken) {
        return apiErrors.badRequest('Bunny uploads must include videoId and uploadToken');
      }

      const grant = readBunnyUploadGrant(normalizedUploadToken, {
        userId: session.user.id,
        projectId,
        videoId: normalizedVideoId,
      });
      if (!grant) {
        return apiErrors.forbidden('Invalid Bunny upload token');
      }

      if (grant.targetVideoId || grant.folderId !== folderId)
        return apiErrors.forbidden('Upload destination does not match its original folder');

      // See the versions route: Bunny reports no size at all until it has
      // finished encoding, so the size the upload was admitted on is what the
      // account is charged until a real figure arrives.
      const sizeCheck = await checkBunnyUpload(normalizedVideoId);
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

      const savedDestination = await db.videoUploadSession.findUnique({
        where: { id: finalizeResult.sessionId },
        select: { folderId: true, targetVideoId: true },
      });
      if (
        !savedDestination ||
        savedDestination.targetVideoId ||
        savedDestination.folderId !== folderId
      )
        return apiErrors.forbidden('Upload destination does not match its original folder');
      versionSizeBytes = finalizeResult.sizeBytes;
      finalizedR2Session = {
        sessionId: finalizeResult.sessionId,
        reservationId: finalizeResult.reservationId,
        billedUserId: finalizeResult.billedUserId,
        thumbnailProxyUrl: finalizeResult.thumbnailProxyUrl,
      };
    }

    const persistedVideoId =
      normalizedProviderId === 'r2'
        ? typeof objectKey === 'string'
          ? objectKey.trim()
          : ''
        : normalizedVideoId;

    // Get the next position
    const lastVideo = await db.video.findFirst({
      where: { projectId },
      orderBy: { position: 'desc' },
    });
    const nextPosition = (lastVideo?.position ?? -1) + 1;

    // Create video with initial version
    const video = await contentTransaction([projectId], async (tx) => {
      const currentAccess = await checkFolderAccess(projectId, folderId, session.user.id, tx);
      if (!currentAccess?.canEdit)
        throw new ContentError(403, 'Upload destination was removed or access was revoked');
      if (finalizedR2Session) {
        const consumed = await tx.videoUploadSession.updateMany({
          where: {
            id: finalizedR2Session.sessionId,
            status: 'INITIATED',
            userId: session.user.id,
            projectId,
            objectKey: persistedVideoId,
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

      // Released in the transaction that records the size, so the bytes are never
      // counted twice and never counted zero times.
      if (normalizedProviderId === 'bunny') {
        versionSizeBytes = await settleBunnySizeForAttach(tx, normalizedVideoId, versionSizeBytes);
      }
      if (bunnyReservation) {
        await tx.uploadReservation.deleteMany({
          where: {
            id: bunnyReservation,
            billedUserId: project.workspace.ownerId,
            purpose: UPLOAD_RESERVATION_PURPOSES.BUNNY,
          },
        });
      }

      return tx.video.create({
        data: {
          title: title.trim(),
          description: description?.trim() || null,
          position: nextPosition,
          folderId,
          projectId,
          versions: {
            create: {
              versionNumber: 1,
              providerId: normalizedProviderId,
              videoId: persistedVideoId,
              originalUrl: videoUrl,
              title: title.trim(),
              // A Bunny thumbnail is derived here rather than taken from the client,
              // so the stored URL is always the unsigned canonical one.
              thumbnailUrl:
                normalizedProviderId === 'r2'
                  ? (finalizedR2Session?.thumbnailProxyUrl ?? '/placeholder-video-thumbnail.png')
                  : normalizedProviderId === 'bunny'
                    ? canonicalBunnyThumbnailUrl(persistedVideoId)
                    : thumbnailUrl || null,
              duration: duration || null,
              sizeBytes: versionSizeBytes,
              isActive: true,
              // The caller, or the owner of the API token the request came in on.
              uploadedById: session.user.id,
              ...initialComments,
            },
          },
        },
        include: {
          versions: true,
          _count: { select: { versions: true } },
        },
      });
    });

    if (initialComments.comments)
      await announceUploadComments(
        initialComments.comments.createMany.data,
        video.versions[0].id,
        video,
        project,
        { id: session.user.id, name: session.user.name }
      ).catch((err) => logError('Failed to announce upload comments', err));

    // Notify everyone who can see the video (fire-and-forget, skips the uploader)
    const baseUrl = process.env.NEXTAUTH_URL || '';
    notifyProjectTeam({ projectId: project.id, videoId: video.id }, session.user.id, {
      type: 'new_video',
      projectName: project.name,
      videoTitle: title.trim(),
      addedBy: session.user.name || 'A team member',
      url: `${baseUrl}/watch/${video.id}`,
    }).catch((err) => logError('Notification failed:', err));

    await recordEvent({
      name: 'VIDEO_ADDED',
      dedupeKey: eventKey('VIDEO_ADDED', video.id),
      // userId stays the account the scoreboard counts; actorId is who added it.
      userId: project.ownerId,
      actorId: session.user.id,
    });

    const response = successResponse(
      { ...video, versions: video.versions.map((version) => withSignedThumbnail(version)) },
      201
    );
    return withCacheControl(response, 'private, no-store');
  } catch (error) {
    if (error instanceof ContentError) return apiErrors.forbidden(error.message);
    if (error instanceof BunnyUploadRejectedError) {
      return apiErrors.badRequest(BUNNY_UPLOAD_REJECTED_MESSAGE);
    }
    logError('Error creating video:', error);
    return apiErrors.internalError('Failed to create video');
  }
}

export const GET = withApiToken('read', handleGet);
export const POST = withApiToken('upload', handlePost);
