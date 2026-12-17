import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';

// The watch page loads a version's whole thread in one response, so the thread
// has a ceiling of its own on top of the limit on each comment.
export const MAX_COMMENTS_PER_VERSION = 5000;
export const MAX_COMMENT_CHARS_PER_VERSION = 2_000_000;

export const VERSION_THREAD_FULL_MESSAGE = 'This version has reached its comment limit.';

/**
 * Whether a version's thread can take `incomingCount` more comments of
 * `incomingChars` in total. An edit adds text and no comment, so it is held to
 * the text ceiling only: a thread that already has more comments than the
 * ceiling allows can still have one of them corrected.
 */
export async function versionThreadHasRoom(
  versionId: string,
  incomingCount: number,
  incomingChars: number,
  client: Prisma.TransactionClient | typeof db = db
): Promise<boolean> {
  const [thread] = await client.$queryRaw<[{ count: bigint; chars: bigint }]>`
    SELECT COUNT(*)::bigint AS count,
           COALESCE(SUM(char_length(COALESCE(content, ''))), 0)::bigint AS chars
    FROM comments
    WHERE "versionId" = ${versionId}
  `;
  return (
    (incomingCount === 0 ||
      Number(thread?.count ?? 0) + incomingCount <= MAX_COMMENTS_PER_VERSION) &&
    Number(thread?.chars ?? 0) + incomingChars <= MAX_COMMENT_CHARS_PER_VERSION
  );
}
