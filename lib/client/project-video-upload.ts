'use client';

import {
  saveUploadThreads,
  freezeReview,
  finishReview,
  readReview,
} from '@/lib/client/upload-review';
import { offerReviewCopy } from '@/lib/client/review-copy';
import { rememberLocalReview } from '@/lib/client/local-review';
import { cleanupPendingR2VideoUpload, uploadVideoToR2 } from '@/lib/client/r2-video-upload';
import type { DirectUploadProvider } from '@/components/video-page/types';
import { apiRequestError } from '@/lib/client/api-error';
import { BUNNY_TUS_OPTIONS, pinToCreatedUpload } from '@/lib/client/bunny-tus';

export const VIDEO_FILE_EXTENSIONS = ['mp4', 'webm', 'ogg', 'mov', 'm4v', 'mkv'];

export type ActiveTusUpload = { abort: (shouldTerminate?: boolean) => Promise<unknown> | void };

export type PendingProjectUploadCleanup =
  | { type: 'bunny'; videoId: string; uploadToken: string }
  | {
      type: 'r2';
      objectKey: string;
      uploadToken: string;
      reservationId: string | null;
      thumbnailObjectKey?: string;
    };

export type ProjectVideoUploadProgress = {
  onProgress?: (progress: number) => void;
  onStatus?: (status: string) => void;
  onTusUploadReady?: (upload: ActiveTusUpload) => void;
  onPendingUpload?: (pending: PendingProjectUploadCleanup) => void;
  isCancelled?: () => boolean;
};

export function isVideoFile(file: Pick<File, 'name' | 'type'>): boolean {
  if (file.type.startsWith('video/')) return true;
  const ext = file.name.split('.').pop()?.toLowerCase();
  return !!ext && VIDEO_FILE_EXTENSIONS.includes(ext);
}

export function extractVideoFiles(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer?.files?.length) return [];
  return Array.from(dataTransfer.files).filter(isVideoFile);
}

export function getDefaultTitleFromFile(file: File): string {
  const withoutExt = file.name.replace(/\.[^/.]+$/, '').trim();
  return withoutExt || file.name;
}

export async function cleanupPendingProjectUpload(
  projectId: string,
  pending: PendingProjectUploadCleanup,
  keepalive = false
): Promise<void> {
  try {
    if (pending.type === 'bunny') {
      await fetch(`/api/projects/${projectId}/videos/bunny-init`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: pending.videoId, uploadToken: pending.uploadToken }),
        keepalive,
      });
    } else {
      await cleanupPendingR2VideoUpload(
        projectId,
        {
          objectKey: pending.objectKey,
          uploadToken: pending.uploadToken,
          reservationId: pending.reservationId,
          thumbnailObjectKey: pending.thumbnailObjectKey,
        },
        keepalive
      );
    }
  } catch (error) {
    console.error('Failed to cleanup pending project upload:', error);
  }
}

/**
 * Saves an uploaded file either as a new file in the project or, with
 * `targetVideoId`, as the new active version of that file.
 */
async function saveUploadedVideo(
  projectId: string,
  targetVideoId: string | null,
  newFile: Record<string, unknown>,
  version: Record<string, unknown>,
  localFile: File,
  bunny = false
): Promise<string | undefined> {
  const response = await fetch(
    targetVideoId
      ? `/api/projects/${projectId}/videos/${targetVideoId}/versions`
      : `/api/projects/${projectId}/videos`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(targetVideoId ? { ...version, setActive: true } : newFile),
        uploadComments: freezeReview(localFile),
      }),
    }
  );
  const payload = (await response.json().catch(() => null)) as {
    error?: string;
    data?: {
      id?: string;
      uploadedById?: string;
      versions?: { id?: string; uploadedById?: string }[];
    };
  } | null;
  if (!response.ok) {
    throw apiRequestError(
      payload,
      targetVideoId ? 'Failed to create version' : 'Failed to create video'
    );
  }
  const savedVersion = targetVideoId ? payload?.data : payload?.data?.versions?.[0];
  const versionId = savedVersion?.id;
  const reviewed = readReview(localFile);
  if (versionId && bunny && savedVersion.uploadedById)
    rememberLocalReview(versionId, savedVersion.uploadedById, localFile, reviewed?.time);
  await saveUploadThreads(localFile, targetVideoId ?? payload?.data?.id, savedVersion);
  finishReview(localFile, true, savedVersion, !bunny);
  return targetVideoId ?? payload?.data?.id;
}

export async function uploadProjectVideo(
  projectId: string,
  file: File,
  options: {
    provider: DirectUploadProvider;
    folderId?: string | null;
    /** Adds the upload as the new active version of this file instead of a new file. */
    targetVideoId?: string | null;
    title?: string;
    description?: string | null;
    versionLabel?: string | null;
  } & ProjectVideoUploadProgress
): Promise<string | undefined> {
  const {
    provider,
    folderId = null,
    targetVideoId = null,
    versionLabel = null,
    title: titleOverride,
    description = null,
    onProgress,
    onStatus,
    onTusUploadReady,
    onPendingUpload,
    isCancelled,
  } = options;

  const title = titleOverride?.trim() || getDefaultTitleFromFile(file);
  let pendingCleanup: PendingProjectUploadCleanup | null = null;
  let preview: ReturnType<typeof offerReviewCopy>;

  try {
    if (provider === 'r2') {
      onStatus?.('Initializing upload...');
      const uploaded = await uploadVideoToR2(projectId, file, {
        folderId,
        targetVideoId,
        onProgress: (progress) => {
          onProgress?.(progress);
          onStatus?.(`Uploading... ${progress}%`);
        },
      });

      pendingCleanup = {
        type: 'r2',
        objectKey: uploaded.objectKey,
        uploadToken: uploaded.uploadToken,
        reservationId: uploaded.reservationId,
        thumbnailObjectKey: uploaded.thumbnailObjectKey,
      };
      onPendingUpload?.(pendingCleanup);

      if (isCancelled?.()) {
        throw new Error('Upload cancelled');
      }

      onStatus?.('Saving video...');
      const shared = {
        videoUrl: uploaded.proxyUrl,
        providerId: 'r2',
        thumbnailUrl: uploaded.thumbnailUrl || '/placeholder-video-thumbnail.png',
        duration: uploaded.duration,
        uploadToken: uploaded.uploadToken,
        objectKey: uploaded.objectKey,
        reservationId: uploaded.reservationId,
      };
      const saved = await saveUploadedVideo(
        projectId,
        targetVideoId,
        { ...shared, folderId, title, description, videoId: uploaded.objectKey },
        { ...shared, providerVideoId: uploaded.objectKey, versionLabel },
        file
      );

      pendingCleanup = null;
      return saved;
    }

    onStatus?.('Initializing upload...');
    const initResponse = await fetch(`/api/projects/${projectId}/videos/bunny-init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The server checks this against the quota and holds a reservation for it,
      // so an upload that cannot fit is turned away before any of it is sent.
      body: JSON.stringify(
        targetVideoId
          ? { targetVideoId, title, sizeBytes: file.size.toString() }
          : { folderId, title, sizeBytes: file.size.toString() }
      ),
    });

    const initPayload = (await initResponse.json().catch(() => null)) as {
      data?: {
        videoId: string;
        reviewCopyAvailable?: boolean;
        libraryId: string;
        signature: string;
        expirationTime: number;
        uploadToken: string;
      };
      error?: string;
    } | null;

    if (!initResponse.ok || !initPayload?.data) {
      throw apiRequestError(initPayload, 'Failed to initialize upload');
    }

    const { videoId, libraryId, signature, expirationTime, uploadToken } = initPayload.data;
    pendingCleanup = { type: 'bunny', videoId, uploadToken };
    onPendingUpload?.(pendingCleanup);

    if (isCancelled?.()) {
      throw new Error('Upload cancelled');
    }

    const { Upload } = await import('tus-js-client');
    preview = offerReviewCopy(file, {
      projectId,
      videoId,
      uploadToken,
      reviewCopyAvailable: initPayload.data.reviewCopyAvailable,
    });
    await new Promise<void>((resolve, reject) => {
      const upload = new Upload(file, {
        ...BUNNY_TUS_OPTIONS,
        headers: {
          AuthorizationSignature: signature,
          AuthorizationExpire: expirationTime.toString(),
          VideoId: videoId,
          LibraryId: libraryId,
        },
        metadata: {
          filetype: file.type,
          title,
        },
        onError: (error) => {
          onTusUploadReady?.({ abort: () => undefined });
          reject(new Error(error.message));
        },
        onProgress: (bytesUploaded, bytesTotal) => {
          const percentage = Math.floor((bytesUploaded / bytesTotal) * 1000) / 10;
          onProgress?.(percentage);
          onStatus?.(`Uploading... ${percentage}%`);
        },
        onSuccess: () => {
          onTusUploadReady?.({ abort: () => preview?.cancel() });
          resolve();
        },
      });

      pinToCreatedUpload(upload);
      onTusUploadReady?.({
        abort: (terminate) => {
          preview?.cancel();
          return upload.abort(terminate);
        },
      });
      upload.start();
    });
    preview?.finish();

    if (isCancelled?.()) {
      throw new Error('Upload cancelled');
    }

    onStatus?.('Saving video...');
    const shared = {
      videoUrl: `https://iframe.mediadelivery.net/embed/${libraryId}/${videoId}`,
      providerId: 'bunny',
      reviewCopyRequested: preview?.requested(),
      // The server derives a Bunny version's thumbnail itself.
      thumbnailUrl: null,
      duration: null,
      uploadToken,
    };
    const saved = await saveUploadedVideo(
      projectId,
      targetVideoId,
      { ...shared, folderId, title, description, videoId },
      { ...shared, providerVideoId: videoId, versionLabel },
      file,
      true
    );

    pendingCleanup = null;
    return saved;
  } catch (error) {
    finishReview(file, false);
    preview?.cancel();
    if (pendingCleanup) {
      await cleanupPendingProjectUpload(projectId, pendingCleanup);
    }
    throw error;
  }
}
