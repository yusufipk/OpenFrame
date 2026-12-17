import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { r2Client, R2_BUCKET_NAME } from '@/lib/r2';
import { db } from '@/lib/db';
import { runWithConcurrency } from '@/lib/async-pool';
import { videoProxyPathToObjectKey } from '@/lib/video-upload-validation';
import { subtitleProxyPathToObjectKey } from '@/lib/subtitle-validation';
import { logError } from '@/lib/logger';
import { brandAssetPathToObjectKey, brandAssetUrl } from '@/lib/project-branding';
import { forgetMediaUploads } from '@/lib/media-uploads';

/** The path prefix for images served by the upload API. */
const IMAGE_PATH_PREFIX = '/api/upload/image/';
/** The path prefix for audio URLs served by the upload API. */
const AUDIO_PATH_PREFIX = '/api/upload/audio/';
const CLEANUP_DELETE_CONCURRENCY = 5;
const SAFE_IMAGE_PATH =
  /^\/api\/upload\/image\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]+$/i;
const SAFE_AUDIO_PATH =
  /^\/api\/upload\/audio\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]+$/i;

export interface R2CleanupResult {
  attempted: number;
  failed: number;
  failedKeys: string[];
}

/**
 * Extract the R2 object key from a media URL.
 * Accept only canonical upload URLs before deriving a storage key.
 */
export function mediaUrlToKey(url: string): string | null {
  if (SAFE_AUDIO_PATH.test(url)) {
    const filename = url.slice(AUDIO_PATH_PREFIX.length);
    return filename ? `voice/${filename}` : null;
  } else if (SAFE_IMAGE_PATH.test(url)) {
    const filename = url.slice(IMAGE_PATH_PREFIX.length);
    return filename ? `images/${filename}` : null;
  }

  return (
    subtitleProxyPathToObjectKey(url) ??
    videoProxyPathToObjectKey(url) ??
    brandAssetPathToObjectKey(url)
  );
}

/** Whether a URL names an object under the shared `images/` or `voice/` prefix. */
function isSharedAttachmentUrl(url: string): boolean {
  return SAFE_IMAGE_PATH.test(url) || SAFE_AUDIO_PATH.test(url);
}

export interface MediaReferenceOptions {
  /**
   * Videos whose own rows do not count as references. For the callers that
   * remove the files of a video before they remove its rows.
   */
  ignoreVideoIds?: string[];
}

// Postgres takes at most 32767 bind values per statement, and two of the
// queries below bind the list twice.
const REFERENCE_LOOKUP_CHUNK = 5000;

/**
 * Which of these image and voice URLs some row still points at.
 *
 * Images and voice notes share two flat prefixes, and one file is routinely
 * named by more than one row: a comment image is also an asset of its video.
 * Every table that can hold such a URL is read here, so a delete path cannot
 * forget one. Each path used to carry its own shorter list, and whichever table
 * it left out was a way to get somebody else's file deleted.
 */
export async function findReferencedMediaUrls(
  urls: string[],
  options: MediaReferenceOptions = {}
): Promise<Set<string>> {
  const candidates = [...new Set(urls.filter(isSharedAttachmentUrl))];
  const referenced = new Set<string>();
  if (candidates.length === 0) return referenced;

  const ignored = options.ignoreVideoIds ?? [];
  const otherVideo = ignored.length > 0 ? { notIn: ignored } : undefined;
  const note = (url: string | null | undefined) => {
    if (url) referenced.add(url);
  };

  for (let start = 0; start < candidates.length; start += REFERENCE_LOOKUP_CHUNK) {
    const chunk = candidates.slice(start, start + REFERENCE_LOOKUP_CHUNK);
    const [comments, commentImages, assets, versions, feedback, feedbackScreenshots] =
      await Promise.all([
        db.comment.findMany({
          where: {
            OR: [{ voiceUrl: { in: chunk } }, { imageUrl: { in: chunk } }],
            ...(otherVideo ? { version: { videoParentId: otherVideo } } : {}),
          },
          select: { voiceUrl: true, imageUrl: true },
        }),
        db.commentImage.findMany({
          where: {
            url: { in: chunk },
            ...(otherVideo ? { comment: { version: { videoParentId: otherVideo } } } : {}),
          },
          select: { url: true },
        }),
        db.videoAsset.findMany({
          where: {
            OR: [{ sourceUrl: { in: chunk } }, { thumbnailUrl: { in: chunk } }],
            ...(otherVideo ? { videoId: otherVideo } : {}),
          },
          select: { sourceUrl: true, thumbnailUrl: true },
        }),
        db.videoVersion.findMany({
          where: {
            OR: [{ originalUrl: { in: chunk } }, { thumbnailUrl: { in: chunk } }],
            ...(otherVideo ? { videoParentId: otherVideo } : {}),
          },
          select: { originalUrl: true, thumbnailUrl: true },
        }),
        db.userFeedback.findMany({
          where: { screenshotUrl: { in: chunk } },
          select: { screenshotUrl: true },
        }),
        db.userFeedbackScreenshot.findMany({
          where: { url: { in: chunk } },
          select: { url: true },
        }),
      ]);

    comments.forEach((row) => {
      note(row.voiceUrl);
      note(row.imageUrl);
    });
    commentImages.forEach((row) => note(row.url));
    assets.forEach((row) => {
      note(row.sourceUrl);
      note(row.thumbnailUrl);
    });
    versions.forEach((row) => {
      note(row.originalUrl);
      note(row.thumbnailUrl);
    });
    feedback.forEach((row) => note(row.screenshotUrl));
    feedbackScreenshots.forEach((row) => note(row.url));
  }

  // The rows above were matched on either column, so drop what was not asked for.
  const asked = new Set(candidates);
  for (const url of referenced) if (!asked.has(url)) referenced.delete(url);
  return referenced;
}

/**
 * Delete a list of media files from R2 (best-effort, logs failures).
 *
 * Call it after the rows that pointed at the files are gone, or name the videos
 * being removed in `options`. An image or voice file that any other row still
 * points at is left where it is.
 */
export async function deleteMediaFilesBestEffort(
  mediaUrls: string[],
  signal?: AbortSignal,
  options: MediaReferenceOptions = {}
): Promise<R2CleanupResult> {
  const invalidUrls: string[] = [];
  const failedKeys = new Set<string>();

  let referencedUrls = new Set<string>();
  let referenceLookupFailed = false;
  let blockedCount = 0;
  try {
    referencedUrls = await findReferencedMediaUrls(mediaUrls, options);
  } catch (err) {
    // Not knowing is treated as "still in use": a file that stays one sweep too
    // long costs storage, a file removed from under a live row cannot be undone.
    referenceLookupFailed = true;
    logError('Failed to look up media references before R2 cleanup:', err);
  }

  const deletableUrls = mediaUrls.filter((url) => {
    if (!isSharedAttachmentUrl(url)) return true;
    if (referenceLookupFailed) {
      const key = mediaUrlToKey(url);
      if (key && !failedKeys.has(key)) {
        failedKeys.add(key);
        blockedCount += 1;
      }
      return false;
    }
    return !referencedUrls.has(url);
  });

  const urlsByKey = new Map<string, string>();
  const mediaKeys = [
    ...new Set(
      deletableUrls
        .map((url) => {
          const key = mediaUrlToKey(url);
          if (!key) invalidUrls.push(url);
          else urlsByKey.set(key, url);
          return key;
        })
        .filter((key): key is string => Boolean(key))
    ),
  ];

  if (invalidUrls.length > 0) {
    console.error('Skipping non-canonical media URLs during R2 cleanup', {
      rejectedCount: invalidUrls.length,
      rejectedSamples: invalidUrls.slice(0, 10),
    });
  }

  await runWithConcurrency(mediaKeys, CLEANUP_DELETE_CONCURRENCY, async (key) => {
    if (signal?.aborted) {
      failedKeys.add(key);
      return;
    }
    try {
      await r2Client.send(
        new DeleteObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }),
        ...(signal ? [{ abortSignal: signal }] : [])
      );
    } catch (err) {
      failedKeys.add(key);
      logError(`Failed to delete media from R2 (key: ${key}):`, err);
    }
  });

  const removedUploadUrls = mediaKeys
    .filter((key) => !failedKeys.has(key))
    .map((key) => urlsByKey.get(key))
    .filter((url): url is string => !!url && isSharedAttachmentUrl(url));
  await forgetMediaUploads(removedUploadUrls).catch((err) =>
    logError('Failed to drop upload records after R2 cleanup:', err)
  );

  return {
    attempted: mediaKeys.length + blockedCount,
    failed: failedKeys.size,
    failedKeys: [...failedKeys],
  };
}

/**
 * Collect all media URLs from comments under a given video (all versions).
 */
export async function collectVideoMediaUrls(videoId: string): Promise<string[]> {
  const [comments, assets, versions, subtitles] = await Promise.all([
    db.comment.findMany({
      where: {
        OR: [{ voiceUrl: { not: null } }, { images: { some: {} } }],
        version: { videoParentId: videoId },
      },
      select: { voiceUrl: true, images: { select: { url: true } } },
    }),
    db.videoAsset.findMany({
      where: {
        videoId,
        provider: 'R2_IMAGE',
      },
      select: { sourceUrl: true },
    }),
    db.videoVersion.findMany({
      where: { videoParentId: videoId, providerId: { in: ['r2', 'r2-image'] } },
      select: { originalUrl: true, thumbnailUrl: true },
    }),
    db.videoSubtitle.findMany({
      where: { version: { videoParentId: videoId } },
      select: { sourceUrl: true },
    }),
  ]);
  const urls: string[] = [];
  comments.forEach((c) => {
    if (c.voiceUrl) urls.push(c.voiceUrl);
    c.images.forEach((image) => urls.push(image.url));
  });
  assets.forEach((asset) => {
    if (asset.sourceUrl) urls.push(asset.sourceUrl);
  });
  versions.forEach((version) => {
    if (version.originalUrl) urls.push(version.originalUrl);
    if (version.thumbnailUrl) urls.push(version.thumbnailUrl);
  });
  subtitles.forEach((subtitle) => {
    if (subtitle.sourceUrl) urls.push(subtitle.sourceUrl);
  });
  return urls;
}

/**
 * Collect all media URLs from comments under all videos in a project.
 */
export async function collectProjectMediaUrls(projectId: string): Promise<string[]> {
  const [comments, assets, versions, subtitles, brandedProjects] = await Promise.all([
    db.comment.findMany({
      where: {
        OR: [{ voiceUrl: { not: null } }, { images: { some: {} } }],
        version: { video: { projectId } },
      },
      select: { voiceUrl: true, images: { select: { url: true } } },
    }),
    db.videoAsset.findMany({
      where: {
        provider: 'R2_IMAGE',
        video: { projectId },
      },
      select: { sourceUrl: true },
    }),
    db.videoVersion.findMany({
      where: { providerId: { in: ['r2', 'r2-image'] }, video: { projectId } },
      select: { originalUrl: true, thumbnailUrl: true },
    }),
    db.videoSubtitle.findMany({
      where: { version: { video: { projectId } } },
      select: { sourceUrl: true },
    }),
    db.project.findMany({
      where: { id: projectId },
      select: { id: true, brandBannerKey: true, brandLogoKey: true },
    }),
  ]);
  const urls: string[] = [];
  comments.forEach((c) => {
    if (c.voiceUrl) urls.push(c.voiceUrl);
    c.images.forEach((image) => urls.push(image.url));
  });
  assets.forEach((asset) => {
    if (asset.sourceUrl) urls.push(asset.sourceUrl);
  });
  versions.forEach((version) => {
    if (version.originalUrl) urls.push(version.originalUrl);
    if (version.thumbnailUrl) urls.push(version.thumbnailUrl);
  });
  subtitles.forEach((subtitle) => {
    if (subtitle.sourceUrl) urls.push(subtitle.sourceUrl);
  });
  brandedProjects.forEach((project) => {
    for (const key of [project.brandBannerKey, project.brandLogoKey]) {
      const url = brandAssetUrl(project.id, key);
      if (url) urls.push(url);
    }
  });
  return urls;
}

/**
 * Collect all media URLs from comments under all projects in a workspace.
 */
export async function collectWorkspaceMediaUrls(workspaceId: string): Promise<string[]> {
  const [comments, assets, versions, subtitles, brandedProjects] = await Promise.all([
    db.comment.findMany({
      where: {
        OR: [{ voiceUrl: { not: null } }, { images: { some: {} } }],
        version: { video: { project: { workspaceId } } },
      },
      select: { voiceUrl: true, images: { select: { url: true } } },
    }),
    db.videoAsset.findMany({
      where: {
        provider: 'R2_IMAGE',
        video: { project: { workspaceId } },
      },
      select: { sourceUrl: true },
    }),
    db.videoVersion.findMany({
      where: { providerId: { in: ['r2', 'r2-image'] }, video: { project: { workspaceId } } },
      select: { originalUrl: true, thumbnailUrl: true },
    }),
    db.videoSubtitle.findMany({
      where: { version: { video: { project: { workspaceId } } } },
      select: { sourceUrl: true },
    }),
    db.project.findMany({
      where: { workspaceId },
      select: { id: true, brandBannerKey: true, brandLogoKey: true },
    }),
  ]);
  const urls: string[] = [];
  comments.forEach((c) => {
    if (c.voiceUrl) urls.push(c.voiceUrl);
    c.images.forEach((image) => urls.push(image.url));
  });
  assets.forEach((asset) => {
    if (asset.sourceUrl) urls.push(asset.sourceUrl);
  });
  versions.forEach((version) => {
    if (version.originalUrl) urls.push(version.originalUrl);
    if (version.thumbnailUrl) urls.push(version.thumbnailUrl);
  });
  subtitles.forEach((subtitle) => {
    if (subtitle.sourceUrl) urls.push(subtitle.sourceUrl);
  });
  brandedProjects.forEach((project) => {
    for (const key of [project.brandBannerKey, project.brandLogoKey]) {
      const url = brandAssetUrl(project.id, key);
      if (url) urls.push(url);
    }
  });
  return urls;
}

/**
 * Delete all media files for a video from R2.
 * Call BEFORE deleting the video from the database (cascade would remove comment rows).
 */
export async function cleanupVideoMediaFiles(videoId: string) {
  const urls = await collectVideoMediaUrls(videoId);
  // The rows still exist at this point, so their own references are set aside.
  await deleteMediaFilesBestEffort(urls, undefined, { ignoreVideoIds: [videoId] });
}

/**
 * Delete all media files for a project from R2.
 * Call BEFORE deleting the project from the database.
 */
export async function cleanupProjectMediaFiles(projectId: string) {
  const [urls, videos] = await Promise.all([
    collectProjectMediaUrls(projectId),
    db.video.findMany({ where: { projectId }, select: { id: true } }),
  ]);
  await deleteMediaFilesBestEffort(urls, undefined, {
    ignoreVideoIds: videos.map((video) => video.id),
  });
}

/**
 * Delete all media files for a workspace from R2.
 * Call BEFORE deleting the workspace from the database.
 */
export async function cleanupWorkspaceMediaFiles(workspaceId: string) {
  const [urls, videos] = await Promise.all([
    collectWorkspaceMediaUrls(workspaceId),
    db.video.findMany({ where: { project: { workspaceId } }, select: { id: true } }),
  ]);
  await deleteMediaFilesBestEffort(urls, undefined, {
    ignoreVideoIds: videos.map((video) => video.id),
  });
}
