import { db } from '@/lib/db';

// Prisma answers a `_count` inside a list with an aggregate over the whole counted table,
// joined to the listed rows, so opening one video read every comment of every account.
// These give the same numbers from the rows that are named, through their indexes.

/** How many comments, replies included, each of these versions has. */
export async function countCommentsByVersion(versionIds: string[]): Promise<Map<string, number>> {
  if (versionIds.length === 0) return new Map();
  const rows = await db.comment.groupBy({
    by: ['versionId'],
    where: { versionId: { in: versionIds } },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.versionId, row._count._all]));
}

/** How many versions each of these videos has. */
export async function countVersionsByVideo(videoIds: string[]): Promise<Map<string, number>> {
  if (videoIds.length === 0) return new Map();
  const rows = await db.videoVersion.groupBy({
    by: ['videoParentId'],
    where: { videoParentId: { in: videoIds } },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.videoParentId, row._count._all]));
}
