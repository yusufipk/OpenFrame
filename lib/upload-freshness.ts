import type { Prisma } from '@prisma/client';
import {
  consumeMediaUploads,
  findAttachableUpload,
  UNATTACHED_UPLOAD_TTL_MS,
  UPLOAD_ALREADY_ATTACHED_MESSAGE,
  UploadAlreadyAttachedError,
  type MediaUploadClaim,
  type MediaUploadKind,
} from '@/lib/media-uploads';

export { UNATTACHED_UPLOAD_TTL_MS, UPLOAD_ALREADY_ATTACHED_MESSAGE, UploadAlreadyAttachedError };

export type AttachmentCheck = { isFresh: boolean; sizeBytes: bigint };

/** The caller and video an attachment is being added for. */
export type AttachmentClaim = Omit<MediaUploadClaim, 'purpose'>;

/**
 * Confirm an upload URL points at a file this caller uploaded for this video a
 * moment ago, and report its size so the caller can bill it against a quota.
 *
 * The age of the object used to be the whole check, which let anyone who had
 * seen a fresh URL attach the file to a row of their own and then delete it.
 */
export async function isFreshAttachment(
  url: string,
  kind: MediaUploadKind,
  claim: AttachmentClaim
): Promise<AttachmentCheck> {
  const prefix = kind === 'audio' ? '/api/upload/audio/' : '/api/upload/image/';
  if (!url.startsWith(prefix)) return { isFresh: false, sizeBytes: BigInt(0) };

  const upload = await findAttachableUpload(url, kind, { ...claim, purpose: 'attachment' });
  if (!upload) return { isFresh: false, sizeBytes: BigInt(0) };
  return { isFresh: true, sizeBytes: upload.sizeBytes };
}

/**
 * Uses up the uploads a request is attaching, inside the transaction that writes
 * the rows for them. Throws `UploadAlreadyAttachedError` when one of them has
 * been attached already, which rolls the whole attachment back.
 */
export async function consumeAttachments(
  tx: Pick<Prisma.TransactionClient, 'mediaUpload'>,
  urls: string[]
): Promise<void> {
  await consumeMediaUploads(tx, urls);
}
