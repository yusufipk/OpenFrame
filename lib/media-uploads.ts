import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';

/**
 * How long an uploaded file may sit in storage before the row that would claim
 * it has to exist. Anything older is treated as an expired upload.
 */
export const UNATTACHED_UPLOAD_TTL_MS = 15 * 60 * 1000;

export type MediaUploadKind = 'image' | 'audio';
export type MediaUploadPurpose = 'attachment' | 'feedback';

/** Who is asking to attach an upload, and what they want to attach it to. */
export interface MediaUploadClaim {
  purpose: MediaUploadPurpose;
  /** The video the attachment will hang off. Null only for feedback. */
  videoId: string | null;
  userId: string | null;
  guestIdentityId: string | null;
}

type MediaUploadClient = Pick<Prisma.TransactionClient, 'mediaUpload'>;

/**
 * Remember who wrote an object and what for. Called by the upload routes right
 * after the object reached storage, so a row always describes a file that exists.
 */
export async function recordMediaUpload(input: {
  url: string;
  kind: MediaUploadKind;
  purpose: MediaUploadPurpose;
  videoId: string | null;
  userId: string | null;
  guestIdentityId: string | null;
  sizeBytes: bigint;
}): Promise<void> {
  await db.mediaUpload.create({
    data: {
      url: input.url,
      kind: input.kind,
      purpose: input.purpose,
      videoId: input.videoId,
      uploaderUserId: input.userId,
      // A signed-in upload belongs to the account, whatever cookies came along.
      guestIdentityId: input.userId ? null : input.guestIdentityId,
      sizeBytes: input.sizeBytes,
    },
  });
}

/**
 * The upload behind `url`, if this caller may attach it.
 *
 * An upload URL is a guessable-once-seen string, and every viewer of a video
 * sees the URLs of its images. Knowing one therefore proves nothing. What does
 * is the row written when the file was uploaded: the file has to have been
 * uploaded by this caller, for this video, a moment ago. Files that never went
 * through an upload route (image review originals, generated thumbnails) have
 * no row and can never be attached.
 */
export async function findAttachableUpload(
  url: string,
  kind: MediaUploadKind,
  claim: MediaUploadClaim,
  client: MediaUploadClient = db
): Promise<{ sizeBytes: bigint } | null> {
  const upload = await client.mediaUpload.findUnique({ where: { url } });
  if (!upload) return null;
  if (upload.kind !== kind || upload.purpose !== claim.purpose) return null;
  if (Date.now() - upload.createdAt.getTime() > UNATTACHED_UPLOAD_TTL_MS) return null;

  if (claim.purpose === 'attachment') {
    if (!claim.videoId || upload.videoId !== claim.videoId) return null;
  }

  if (claim.userId) {
    if (upload.uploaderUserId !== claim.userId) return null;
  } else {
    if (upload.uploaderUserId !== null) return null;
    if (!claim.guestIdentityId || upload.guestIdentityId !== claim.guestIdentityId) return null;
  }

  return { sizeBytes: upload.sizeBytes };
}

/** Thrown inside an attach transaction when an upload has been used up already. */
export class UploadAlreadyAttachedError extends Error {
  constructor() {
    super('Upload already attached');
  }
}

export const UPLOAD_ALREADY_ATTACHED_MESSAGE =
  'This upload is already attached. Please upload the file again.';

/**
 * Uses up the uploads behind `urls` for the rows the surrounding transaction
 * writes. An upload backs one attachment. Without this the same file could be
 * attached again and again while it was fresh, and every one of those rows would
 * be billed to the account that pays for the storage.
 */
export async function consumeMediaUploads(
  client: MediaUploadClient,
  urls: string[]
): Promise<void> {
  const unique = [...new Set(urls)];
  if (unique.length === 0) return;
  const { count } = await client.mediaUpload.deleteMany({ where: { url: { in: unique } } });
  if (count !== unique.length) throw new UploadAlreadyAttachedError();
}

/** Drop the rows of objects that no longer exist. */
export async function forgetMediaUploads(urls: string[]): Promise<void> {
  if (urls.length === 0) return;
  await db.mediaUpload.deleteMany({ where: { url: { in: urls } } });
}
