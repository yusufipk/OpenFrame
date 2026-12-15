// Every way a version gets created records who created it, separately from the
// workspace owner whose storage and bill it lands on. The uploader in each test
// is a workspace ADMIN who is not the owner, because an upload by the owner would
// pass whether the route recorded the caller or the owner.

import { POST as uploadImage } from '@/app/api/upload/image/route';
import { POST as uploadAudio } from '@/app/api/upload/audio/route';
import { POST as postComment } from '@/app/api/versions/[versionId]/comments/route';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyProjectTeam } from '@/lib/notifications';
import { createBunnyUploadToken } from '@/lib/bunny-upload-token';
import { db } from '@/lib/db';
import { POST as addVideo } from '@/app/api/projects/[projectId]/videos/route';
import { POST as addVersion } from '@/app/api/projects/[projectId]/videos/[videoId]/versions/route';
import { POST as uploadImageReview } from '@/app/api/projects/[projectId]/videos/images/route';
import { getScoreboard } from '@/lib/analytics/scoreboard';
import { apiRequest, callRoute, readData } from '../helpers/request';
import { signedInAs, signedOut } from '../helpers/session';
import { addWorkspaceMember, createUser, seedProject, seedVersion } from '../factories';

const { r2Send } = vi.hoisted(() => ({ r2Send: vi.fn() }));
vi.mock('@/lib/r2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/r2')>();
  return { ...actual, r2Client: { send: r2Send } };
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);

const YOUTUBE_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

beforeEach(() => {
  vi.stubEnv('OPENFRAME_ENABLE_ANALYTICS', 'true');
  vi.stubEnv('R2_ACCESS_KEY_ID', 'test-key');
  vi.stubEnv('R2_SECRET_ACCESS_KEY', 'test-secret');
  vi.stubEnv('R2_BUCKET_NAME', 'test-bucket');
  vi.stubEnv('R2_ENDPOINT', 'http://minio-test:9000');
  r2Send.mockReset();
  r2Send.mockResolvedValue({});
});

afterEach(() => vi.unstubAllEnvs());

async function addEditor(workspaceId: string, subscriptionStatus?: 'ACTIVE') {
  const editor = await createUser(subscriptionStatus ? { subscriptionStatus } : undefined);
  await addWorkspaceMember({ workspaceId, userId: editor.id, role: 'ADMIN' });
  return editor;
}

function newVideoRequest(projectId: string, headers?: Record<string, string>) {
  return apiRequest(`/api/projects/${projectId}/videos`, {
    headers,
    body: { title: 'Editor cut', videoUrl: YOUTUBE_URL, videoId: 'dQw4w9WgXcQ' },
  });
}

describe('version uploader', () => {
  it('writes the uploading editor’s validated ranges, drawings and tags with the new video and version', async () => {
    vi.stubEnv('BUNNY_UPLOAD_TOKEN_SECRET', 'test-secret');
    const { workspace, project, owner } = await seedProject();
    const editor = await addEditor(workspace.id);
    signedInAs(editor);
    const projectId = project.id;
    const tag = await db.commentTag.create({
      data: { projectId, name: 'Review', color: '#abcdef' },
    });
    const strokes = [
      {
        points: [
          { x: 0.2, y: 0.1 },
          { x: 0.4, y: 0.7 },
        ],
        color: '#123456',
        width: 3,
      },
    ];
    const body = (id: string, targetVideoId?: string) => ({
      title: 'Sample',
      videoUrl: 'https://iframe.mediadelivery.net/embed/42/' + id,
      videoId: id,
      providerVideoId: id,
      providerId: 'bunny',
      uploadToken: createBunnyUploadToken({
        projectId,
        userId: editor.id,
        videoId: id,
        targetVideoId,
        declaredSizeBytes: BigInt(8000000000),
      }),
      reviewCopyRequested: true,
      uploadComments: [
        {
          content: 'Trim ' + id,
          timestamp: 12.25,
          timestampEnd: 14.5,
          annotationData: strokes,
          tagId: tag.id,
          authorId: owner.id,
          voiceUrl: 'unexpected',
        },
      ],
    });
    const path = '/api/projects/' + projectId + '/videos';
    const invalid = await callRoute(
      addVideo,
      apiRequest(path, {
        body: { ...body('clip-first'), uploadComments: [{ content: 'abc', timestamp: -1 }] },
      }),
      { projectId }
    );
    expect(invalid.status).toBe(400);
    expect(await db.video.count()).toBe(0);
    for (const invalid of [{ timestampEnd: 2 }, { annotationData: [{ bad: true }] }]) {
      const result = await callRoute(
        addVideo,
        apiRequest(path, {
          body: {
            ...body('bad'),
            uploadComments: [{ content: 'invalid', timestamp: 3, ...invalid }],
          },
        }),
        { projectId }
      );
      expect(result.status).toBe(400);
      expect(await db.video.count()).toBe(0);
    }
    const longStroke = { ...strokes[0], points: Array(2000).fill({ x: 0.123456, y: 0.654321 }) };
    const drawing = { content: '', timestamp: 1, annotationData: Array(22).fill(longStroke) };
    const oversized = await callRoute(
      addVideo,
      apiRequest(path, { body: { ...body('big'), uploadComments: [drawing, drawing] } }),
      { projectId }
    );
    expect(oversized.status).toBe(400);
    expect(await db.video.count()).toBe(0);
    const first = await callRoute(addVideo, apiRequest(path, { body: body('clip-first') }), {
      projectId,
    });
    expect(first.status).toBe(201);
    const { id: videoId, versions } = await readData(first);
    expect(versions[0].reviewCopyRequested).toBe(true);
    expect(notifyProjectTeam).toHaveBeenCalledWith(
      { projectId, videoId },
      editor.id,
      expect.objectContaining({ type: 'new_comment', commentText: 'Trim clip-first' })
    );
    const second = await callRoute(
      addVersion,
      apiRequest(path + '/' + videoId + '/versions', { body: body('clip-second', videoId) }),
      { projectId, videoId }
    );
    expect(second.status).toBe(201);
    expect(
      (await db.videoVersion.findFirstOrThrow({ where: { videoId: 'clip-second' } }))
        .reviewCopyRequested
    ).toBe(true);
    expect(
      await db.comment.findMany({
        orderBy: { content: 'asc' },
        select: {
          authorId: true,
          timestamp: true,
          timestampEnd: true,
          annotationData: true,
          tagId: true,
          versionId: true,
          content: true,
          voiceUrl: true,
        },
      })
    ).toEqual([
      {
        authorId: editor.id,
        timestamp: 12.25,
        timestampEnd: 14.5,
        annotationData: JSON.stringify(strokes),
        tagId: tag.id,
        content: 'Trim clip-first',
        versionId: versions[0].id,
        voiceUrl: null,
      },
      {
        authorId: editor.id,
        timestamp: 12.25,
        timestampEnd: 14.5,
        annotationData: JSON.stringify(strokes),
        tagId: tag.id,
        content: 'Trim clip-second',
        versionId: (await readData(second)).id,
        voiceUrl: null,
      },
    ]);
  });
  it('records the team member who adds a video, and keeps the event on the owner', async () => {
    const { owner, workspace, project } = await seedProject();
    const editor = await addEditor(workspace.id);
    signedInAs(editor);

    const response = await callRoute(addVideo, newVideoRequest(project.id), {
      projectId: project.id,
    });

    expect(response.status).toBe(201);
    const version = await db.videoVersion.findFirstOrThrow({
      where: { video: { projectId: project.id } },
    });
    expect(version.uploadedById).toBe(editor.id);

    const event = await db.analyticsEvent.findFirstOrThrow({ where: { name: 'VIDEO_ADDED' } });
    expect(event.userId).toBe(owner.id);
    expect(event.actorId).toBe(editor.id);
  });

  it('records the team member who adds a new version to an existing video', async () => {
    const { workspace, project, video, version: existing } = await seedVersion();
    const editor = await addEditor(workspace.id);
    signedInAs(editor);

    const response = await callRoute(
      addVersion,
      apiRequest(`/api/projects/${project.id}/videos/${video.id}/versions`, {
        body: { videoUrl: YOUTUBE_URL, versionLabel: 'v2' },
      }),
      { projectId: project.id, videoId: video.id }
    );

    expect(response.status).toBe(201);
    const created = await readData<{ id: string }>(response);
    expect(
      (await db.videoVersion.findUniqueOrThrow({ where: { id: created.id } })).uploadedById
    ).toBe(editor.id);
    // A row written before uploaders were recorded is left as it was.
    expect(
      (await db.videoVersion.findUniqueOrThrow({ where: { id: existing.id } })).uploadedById
    ).toBeNull();
  });

  it('records the team members who upload an image review and its next version', async () => {
    const { owner, workspace, project } = await seedProject();
    const editor = await addEditor(workspace.id);
    const retoucher = await addEditor(workspace.id);
    signedInAs(editor);

    const imageRequest = (fields: Record<string, string>) => {
      const form = new FormData();
      form.set('file', new File([PNG], 'review.png', { type: 'image/png' }));
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      return apiRequest(`/api/projects/${project.id}/videos/images`, { rawBody: form });
    };

    const first = await callRoute(uploadImageReview, imageRequest({ title: 'Still' }), {
      projectId: project.id,
    });
    expect(first.status).toBe(201);
    const { id: imageId } = await readData<{ id: string }>(first);

    signedInAs(retoucher);
    const second = await callRoute(
      uploadImageReview,
      imageRequest({ targetVideoId: imageId, versionLabel: 'Retouch' }),
      { projectId: project.id }
    );
    expect(second.status).toBe(201);

    const versions = await db.videoVersion.findMany({
      where: { videoParentId: imageId },
      orderBy: { versionNumber: 'asc' },
      select: { uploadedById: true },
    });
    expect(versions.map((row) => row.uploadedById)).toEqual([editor.id, retoucher.id]);

    // Only a new image is a VIDEO_ADDED; the follow-up version is not.
    const events = await db.analyticsEvent.findMany({ where: { name: 'VIDEO_ADDED' } });
    expect(events.map(({ userId, actorId }) => ({ userId, actorId }))).toEqual([
      { userId: owner.id, actorId: editor.id },
    ]);
  });

  it('credits an upload made with a personal API token to the token owner', async () => {
    const { workspace, project } = await seedProject();
    const editor = await addEditor(workspace.id);
    const token = `of_pat_${'u'.repeat(43)}`;
    await db.apiToken.create({
      data: {
        userId: editor.id,
        name: 'Script',
        tokenHash: createHash('sha256').update(token, 'utf8').digest('hex'),
        prefix: token.slice(0, 13),
        scopes: ['read', 'upload'],
      },
    });
    signedOut();

    const refused = await callRoute(
      addVideo,
      apiRequest('/api/projects/' + project.id + '/videos', {
        headers: { authorization: 'Bearer ' + token },
        body: {
          title: 'Clip',
          videoUrl: YOUTUBE_URL,
          providerId: 'bunny',
          uploadComments: [{ content: 'forbidden', timestamp: 1 }],
        },
      }),
      { projectId: project.id }
    );
    expect(refused.status).toBe(403);
    expect(await db.comment.count()).toBe(0);
    const response = await callRoute(
      addVideo,
      newVideoRequest(project.id, { authorization: `Bearer ${token}` }),
      { projectId: project.id }
    );

    expect(response.status).toBe(201);
    const version = await db.videoVersion.findFirstOrThrow({
      where: { video: { projectId: project.id } },
    });
    expect(version.uploadedById).toBe(editor.id);
  });

  // A regression guard rather than coverage of the new column: the scoreboard
  // counts value events per account, and moving VIDEO_ADDED onto the uploader
  // would make a paying owner whose editors do the uploading look idle.
  it('keeps a team upload counting toward the paying owner on the scoreboard', async () => {
    const { owner, workspace, project } = await seedProject({
      owner: { subscriptionStatus: 'ACTIVE' },
    });
    const editor = await addEditor(workspace.id, 'ACTIVE');
    signedInAs(editor);

    const response = await callRoute(addVideo, newVideoRequest(project.id), {
      projectId: project.id,
    });
    expect(response.status).toBe(201);

    const scoreboard = await getScoreboard({ weeks: 1 });
    const rowFor = (userId: string) => scoreboard.paidAccounts.find((row) => row.userId === userId);
    expect(rowFor(owner.id)?.valueEvents7).toBe(1);
    expect(rowFor(editor.id)?.valueEvents7).toBe(0);
  });
});

it('blocks a deferred attachment or reply when another editor takes over the session', async () => {
  const { owner, workspace, version, video } = await seedVersion();
  signedInAs(await addEditor(workspace.id));
  const headers = { 'x-openframe-upload-owner': owner.id };
  for (const [kind, route] of [
    ['audio', uploadAudio],
    ['image', uploadImage],
  ] as const) {
    const form = new FormData();
    form.append('videoId', video.id);
    form.append(kind, new File([new Uint8Array(PNG)], 'image.png', { type: 'image/png' }));
    const result = await callRoute(
      route,
      apiRequest('/api/upload/' + kind, {
        headers: { ...headers, 'content-length': '420' },
        rawBody: form,
      })
    );
    expect(result.status).toBe(403);
  }
  const response = await callRoute(
    postComment,
    apiRequest('/api/versions/' + version.id + '/comments', {
      headers,
      body: { content: 'pending', timestamp: 1 },
    }),
    { versionId: version.id }
  );
  expect(response.status).toBe(403);
  expect(await db.comment.count({ where: { versionId: version.id } })).toBe(0);
  expect(r2Send).not.toHaveBeenCalled();
});

it.each(['r2', 'bunny'])(
  'deduplicates a delayed %s note and ignores a removed upload tag',
  async (providerId) => {
    const { owner, version } = await seedVersion();
    signedInAs(owner);
    await db.videoVersion.update({
      where: { id: version.id },
      data: { uploadedById: owner.id, duration: 10, providerId },
    });
    const submit = (timestamp = 10.5) =>
      callRoute(
        postComment,
        apiRequest('/api/versions/' + version.id + '/comments', {
          headers: {
            'x-openframe-upload-owner': owner.id,
            'x-openframe-note': '0123456789abcdef0123456789abcdef',
          },
          body: { content: 'Last frame', timestamp, tagId: 'deleted' },
        }),
        { versionId: version.id }
      );
    expect((await submit(10.51)).status).toBe(400);
    expect(await db.comment.count({ where: { versionId: version.id } })).toBe(0);
    const first = await submit();
    expect(first.status).toBe(201);
    const repeated = await submit();
    expect(repeated.status).toBe(200);
    expect((await readData(repeated)).id).toBe((await readData(first)).id);
    expect(
      await db.comment.findMany({
        where: { versionId: version.id },
        select: { content: true, tagId: true, timestamp: true },
      })
    ).toEqual([{ content: 'Last frame', tagId: null, timestamp: 10 }]);
  }
);
