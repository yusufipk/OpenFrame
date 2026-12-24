import { visibleVideoWhere } from '@/lib/content-access';
import { db } from '@/lib/db';

/**
 * How many videos of each project the viewer can see, for a page of project cards.
 *
 * A filtered `_count` on the project list gives the same numbers, but Prisma joins it as an
 * aggregate over the whole videos table, so every list paid for every other account's
 * videos. Naming the projects lets Postgres start from their own rows.
 */
export async function countVisibleVideos(
  projectIds: string[],
  userId: string | undefined
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map();
  const rows = await db.video.groupBy({
    by: ['projectId'],
    where: { projectId: { in: projectIds }, AND: visibleVideoWhere(userId) },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.projectId, row._count._all]));
}
