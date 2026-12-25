// The comment and version counts in the answers that list videos and versions. They come from
// queries of their own, so each answer has to be checked for the right number on the right row.

import { beforeEach, describe, expect, it } from 'vitest';
import type { User } from '@prisma/client';
import { GET as getProject } from '@/app/api/projects/[projectId]/route';
import { GET as listVideos } from '@/app/api/projects/[projectId]/videos/route';
import { GET as getVideo } from '@/app/api/projects/[projectId]/videos/[videoId]/route';
import { GET as listVersions } from '@/app/api/projects/[projectId]/videos/[videoId]/versions/route';
import { GET as watchVideo } from '@/app/api/watch/[videoId]/route';
import { createComment, createVersion, createVideo, seedProject, seedVersion } from '../factories';
import { apiRequest, callRoute, readData } from '../helpers/request';
import { signedInAs } from '../helpers/session';

interface Counted {
  id: string;
  _count: { comments: number };
}

let ids: { projectId: string; reviewed: string; untouched: string; v1: string; v2: string };
let owner: User;
let emptyVersion: string;

beforeEach(async () => {
  const scenario = await seedProject();
  owner = scenario.owner;
  const projectId = scenario.project.id;
  const reviewed = await createVideo({ projectId, position: 0 });
  const untouched = await createVideo({ projectId, position: 1 });
  const v1 = await createVersion({
    videoParentId: reviewed.id,
    versionNumber: 1,
    isActive: false,
  });
  const v2 = await createVersion({ videoParentId: reviewed.id, versionNumber: 2 });
  emptyVersion = (await createVersion({ videoParentId: untouched.id })).id;
  ids = { projectId, reviewed: reviewed.id, untouched: untouched.id, v1: v1.id, v2: v2.id };

  await createComment({ versionId: v1.id });
  const thread = await createComment({ versionId: v2.id });
  await createComment({ versionId: v2.id, parentId: thread.id });
  await createComment({ versionId: v2.id, isResolved: true });
  // Somebody else's rows, which must not end up in any of the numbers.
  const elsewhere = await seedVersion();
  await createComment({ versionId: elsewhere.version.id });
  signedInAs(owner);
});

describe('comment counts of the versions of one video', () => {
  const expectCounts = (versions: Counted[]) =>
    expect(versions.map((version) => [version.id, version._count])).toEqual([
      [ids.v2, { comments: 3 }],
      [ids.v1, { comments: 1 }],
    ]);

  it.each(['true', 'false'])(
    'counts replies on the video (includeComments=%s)',
    async (include) => {
      const params = { projectId: ids.projectId, videoId: ids.reviewed };
      const url = `/api/projects/${ids.projectId}/videos/${ids.reviewed}?includeComments=${include}`;
      const video = await readData<{ versions: Counted[] }>(
        await callRoute(getVideo, apiRequest(url), params)
      );
      expectCounts(video.versions);
      expect('comments' in video.versions[0]).toBe(include === 'true');
    }
  );

  it.each(['true', 'false'])(
    'counts replies on the shared video (includeComments=%s)',
    async (include) => {
      const url = `/api/watch/${ids.reviewed}?includeComments=${include}`;
      const video = await readData<{ versions: Counted[] }>(
        await callRoute(watchVideo, apiRequest(url), { videoId: ids.reviewed })
      );
      expectCounts(video.versions);
      expect('comments' in video.versions[0]).toBe(include === 'true');
    }
  );

  it('counts replies in the version list', async () => {
    const params = { projectId: ids.projectId, videoId: ids.reviewed };
    const url = `/api/projects/${ids.projectId}/videos/${ids.reviewed}/versions`;
    const { versions } = await readData<{ versions: Counted[] }>(
      await callRoute(listVersions, apiRequest(url), params)
    );
    expectCounts(versions);
  });
});

describe('counts in a list of videos', () => {
  it.each([
    ['the project', () => callRoute(getProject, apiRequest(`/api/projects/${ids.projectId}`), ids)],
    [
      'its video list',
      () => callRoute(listVideos, apiRequest(`/api/projects/${ids.projectId}/videos`), ids),
    ],
  ])('gives every video in %s its own numbers', async (_name, request) => {
    const { videos } = await readData<{
      videos: Array<{ id: string; versions: Counted[]; _count: { versions: number } }>;
    }>(await request());
    expect(
      videos.map((video) => ({
        id: video.id,
        versions: video._count.versions,
        active: video.versions.map((version) => [version.id, version._count.comments]),
      }))
    ).toEqual([
      { id: ids.reviewed, versions: 2, active: [[ids.v2, 3]] },
      { id: ids.untouched, versions: 1, active: [[emptyVersion, 0]] },
    ]);
  });
});
