import { getSession, withApiToken } from '@/lib/api-tokens';
import { checkVideoAccess } from '@/lib/content-access';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { validateShareLinkAccess } from '@/lib/share-links';
import { getShareSessionFromRequest } from '@/lib/share-session';
import { apiErrors } from '@/lib/api-response';
import { proxyR2MediaObject } from '@/lib/r2-media-proxy';
import { logError } from '@/lib/logger';

// Only allow UUID filenames with safe extensions
const SAFE_FILENAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]+$/i;

const CONTENT_TYPE_MAP: Record<string, string> = {
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};
function getContentType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  return CONTENT_TYPE_MAP[ext] || 'application/octet-stream';
}

async function handleGet(
  request: NextRequest,
  { params }: { params: Promise<{ filename: string }> }
) {
  try {
    const { filename } = await params;

    // Validate filename to prevent path traversal
    if (!SAFE_FILENAME.test(filename)) {
      return apiErrors.badRequest('Invalid filename');
    }

    // Parallelize the DB lookup and session check to narrow the timing delta
    // between "asset not found" and "asset found, access denied" responses.
    const imageUrl = `/api/upload/image/${filename}`;
    const projectSelect = {
      id: true,
      ownerId: true,
      workspaceId: true,
      visibility: true,
    } as const;
    const videoSelect = {
      id: true,
      projectId: true,
      project: { select: projectSelect },
    } as const;
    const commentSelect = { version: { select: { video: { select: videoSelect } } } } as const;
    const [comments, commentImages, videoAssets, videoVersions, session] = await Promise.all([
      // Two lookups and not one with OR: each column has an index, but Postgres cannot use
      // them for an OR across two tables and read every comment for every picture.
      db.comment.findMany({ where: { imageUrl }, take: 2, select: commentSelect }),
      db.commentImage.findMany({
        where: { url: imageUrl },
        take: 2,
        select: { comment: { select: commentSelect } },
      }),
      db.videoAsset.findMany({
        where: { sourceUrl: imageUrl },
        take: 2,
        select: { video: { select: videoSelect } },
      }),
      // Only the providers whose rows are written from an upload session can own
      // a file here. A thumbnail on any other kind of version is a value its
      // author typed in, and counting it let one account name another account's
      // image and so lock everyone out of it, the owner included.
      db.videoVersion.findMany({
        where: {
          OR: [
            { thumbnailUrl: imageUrl, providerId: { in: ['r2', 'r2-image'] } },
            { originalUrl: imageUrl, providerId: 'r2-image' },
          ],
        },
        take: 2,
        select: { video: { select: videoSelect } },
      }),
      getSession(),
    ]);

    const uniqueVideos = new Map<string, (typeof videoAssets)[number]['video']>();
    [...comments, ...commentImages.map((image) => image.comment)].forEach((comment) => {
      if (comment.version?.video) uniqueVideos.set(comment.version.video.id, comment.version.video);
    });
    videoAssets.forEach((videoAsset) => uniqueVideos.set(videoAsset.video.id, videoAsset.video));
    videoVersions.forEach((videoVersion) =>
      uniqueVideos.set(videoVersion.video.id, videoVersion.video)
    );

    if (uniqueVideos.size > 1) {
      return apiErrors.forbidden('Access denied');
    }

    const video = uniqueVideos.values().next().value ?? null;
    if (!video) {
      return apiErrors.forbidden('Access denied');
    }

    const access = await checkVideoAccess(video.id, session?.user?.id);

    if (!access.hasAccess) {
      const shareSession = getShareSessionFromRequest(request, video.id);
      const shareAccess = shareSession
        ? await validateShareLinkAccess({
            token: shareSession.token,
            projectId: video.projectId,
            videoId: video.id,
            requiredPermission: 'VIEW',
            passwordVerified: shareSession.passwordVerified,
          })
        : null;

      if (!shareAccess?.hasAccess) {
        return apiErrors.forbidden('Access denied');
      }
    }

    const key = `images/${filename}`;
    return proxyR2MediaObject({
      request,
      key,
      fallbackContentType: getContentType(filename),
      cacheControl: 'private, no-store',
      extraHeaders: {
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
      internalErrorMessage: 'Failed to retrieve image',
    });
  } catch (error: unknown) {
    logError('Error serving image:', error);
    return apiErrors.internalError('Failed to retrieve image');
  }
}

export const GET = withApiToken('read', handleGet);
