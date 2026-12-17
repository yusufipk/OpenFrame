// Who may attach an uploaded image or voice note, and when its file may be deleted.
//
// An upload URL is visible to everyone who can see the comment it sits on, so
// knowing one must not be enough to attach the file somewhere else, to point a
// thumbnail at it, or to have it deleted. Each test here is one of the ways
// that used to be possible.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { POST as createComment } from '@/app/api/versions/[versionId]/comments/route';
import { DELETE as deleteComment } from '@/app/api/comments/[commentId]/route';
import { POST as createVideo } from '@/app/api/projects/[projectId]/videos/route';
import { POST as createAsset } from '@/app/api/videos/[videoId]/assets/route';
import { POST as uploadImage } from '@/app/api/upload/image/route';
import { POST as submitFeedback } from '@/app/api/feedback/route';
import { DELETE as deleteFeedback } from '@/app/api/admin/feedback/[feedbackId]/route';
import {
  findAttachableUpload,
  recordMediaUpload,
  UNATTACHED_UPLOAD_TTL_MS,
} from '@/lib/media-uploads';
import { deleteMediaFilesBestEffort } from '@/lib/r2-cleanup';
import { apiRequest, callRoute, readData } from '../helpers/request';
import { signedInAs } from '../helpers/session';
import { addProjectMember, createUser, createVideoAsset, seedVersion } from '../factories';

const IMAGE = '/api/upload/image/11111111-2222-4333-8444-555555555555.png';
const OTHER_IMAGE = '/api/upload/image/66666666-7777-4888-9999-aaaaaaaaaaaa.png';
const VOICE = '/api/upload/audio/bbbbbbbb-cccc-4ddd-8eee-ffffffffffff.webm';
// A one pixel PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);

// tests/setup/api.ts stubs the named helpers in `@/lib/r2` but not `r2Client`,
// which is what the cleanup reaches for. This recorder stands in for it, and for
// the helper the upload routes delete through.
const r2 = vi.hoisted(() => ({ deletedKeys: [] as string[] }));
const deletedKeys = r2.deletedKeys;

vi.mock('@/lib/r2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/r2')>();
  const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
  return {
    ...actual,
    deleteR2Object: async (key: string) => {
      r2.deletedKeys.push(key);
    },
    r2Client: {
      send: async (command: { input?: { Key?: string } }) => {
        if (command instanceof DeleteObjectCommand) r2.deletedKeys.push(command.input?.Key ?? '');
        return {};
      },
    },
  };
});

beforeEach(() => {
  r2.deletedKeys.length = 0;
});

function upload(overrides: Partial<Parameters<typeof recordMediaUpload>[0]> = {}) {
  return recordMediaUpload({
    url: IMAGE,
    kind: 'image',
    purpose: 'attachment',
    videoId: 'video-1',
    userId: 'user-1',
    guestIdentityId: null,
    sizeBytes: BigInt(2048),
    ...overrides,
  });
}

const CLAIM = {
  purpose: 'attachment' as const,
  videoId: 'video-1',
  userId: 'user-1',
  guestIdentityId: null,
};

describe('findAttachableUpload', () => {
  it('finds the upload for the account that made it, on the video it was made for', async () => {
    await upload();

    expect(await findAttachableUpload(IMAGE, 'image', CLAIM)).toEqual({ sizeBytes: BigInt(2048) });
  });

  it('knows nothing about a file that never went through an upload route', async () => {
    expect(await findAttachableUpload(IMAGE, 'image', CLAIM)).toBeNull();
  });

  it.each([
    ['another account', { userId: 'user-2' }],
    ['a signed-out caller', { userId: null }],
    ['another video', { videoId: 'video-2' }],
    ['feedback', { purpose: 'feedback' as const, videoId: null }],
  ])('refuses the same file claimed by %s', async (_label, claim) => {
    await upload();

    expect(await findAttachableUpload(IMAGE, 'image', { ...CLAIM, ...claim })).toBeNull();
  });

  it('refuses an image offered as a voice note', async () => {
    await upload();

    expect(await findAttachableUpload(IMAGE, 'audio', CLAIM)).toBeNull();
  });

  it('refuses an upload older than the attach window', async () => {
    await upload();
    await db.mediaUpload.update({
      where: { url: IMAGE },
      data: { createdAt: new Date(Date.now() - UNATTACHED_UPLOAD_TTL_MS - 1000) },
    });

    expect(await findAttachableUpload(IMAGE, 'image', CLAIM)).toBeNull();
  });

  it('ties a guest upload to the guest identity that made it', async () => {
    await upload({ userId: null, guestIdentityId: 'guest-a' });
    const guest = { ...CLAIM, userId: null };

    expect(
      await findAttachableUpload(IMAGE, 'image', { ...guest, guestIdentityId: 'guest-a' })
    ).not.toBeNull();
    expect(
      await findAttachableUpload(IMAGE, 'image', { ...guest, guestIdentityId: 'guest-b' })
    ).toBeNull();
    expect(
      await findAttachableUpload(IMAGE, 'image', { ...guest, guestIdentityId: null })
    ).toBeNull();
    // A signed-in account does not inherit what a guest in the same browser uploaded.
    expect(
      await findAttachableUpload(IMAGE, 'image', { ...CLAIM, guestIdentityId: 'guest-a' })
    ).toBeNull();
  });
});

describe('attaching an image to a comment', () => {
  function post(versionId: string, imageUrls: string[]) {
    return callRoute(
      createComment,
      apiRequest(`/api/versions/${versionId}/comments`, {
        body: { content: 'see attached', timestamp: 1, imageUrls },
      }),
      { versionId }
    );
  }

  it('accepts the file the commenter uploaded for this video', async () => {
    const { owner, video, version } = await seedVersion();
    signedInAs(owner);
    await upload({ videoId: video.id, userId: owner.id });

    expect((await post(version.id, [IMAGE])).status).toBe(201);
  });

  it('refuses a file somebody else uploaded, even to the same video', async () => {
    const { owner, project, video, version } = await seedVersion();
    const commenter = await createUser();
    await addProjectMember({ projectId: project.id, userId: commenter.id });
    await upload({ videoId: video.id, userId: owner.id });
    signedInAs(commenter);

    const response = await post(version.id, [IMAGE]);

    expect(response.status).toBe(400);
    expect(await db.comment.count()).toBe(0);
  });

  it('refuses a file uploaded for a different video', async () => {
    const { owner, version } = await seedVersion();
    signedInAs(owner);
    await upload({ videoId: 'some-other-video', userId: owner.id });

    expect((await post(version.id, [IMAGE])).status).toBe(400);
  });
});

// One upload reserves storage once. If it could be attached again and again it
// would back any number of rows with a single reservation.
describe('using one upload twice', () => {
  function attachAsset(videoId: string, provider = 'R2_IMAGE', sourceUrl = IMAGE) {
    return callRoute(
      createAsset,
      apiRequest(`/api/videos/${videoId}/assets`, { body: { provider, sourceUrl } }),
      { videoId }
    );
  }

  function comment(versionId: string, body: Record<string, unknown>) {
    return callRoute(
      createComment,
      apiRequest(`/api/versions/${versionId}/comments`, { body: { timestamp: 1, ...body } }),
      { versionId }
    );
  }

  it('makes one asset out of one uploaded image, however often it is offered', async () => {
    const { owner, video } = await seedVersion();
    signedInAs(owner);
    await upload({ videoId: video.id, userId: owner.id });

    const first = await attachAsset(video.id);
    const second = await attachAsset(video.id);

    expect(first.status).toBe(201);
    expect(second.status).toBe(400);
    expect(await db.videoAsset.count()).toBe(1);
    expect(await db.mediaUpload.count()).toBe(0);
  });

  it('lets only one of two requests sent together attach the upload', async () => {
    const { owner, video } = await seedVersion();
    signedInAs(owner);
    await upload({ videoId: video.id, userId: owner.id });

    const responses = await Promise.all([attachAsset(video.id), attachAsset(video.id)]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 400]);
    expect(await db.videoAsset.count()).toBe(1);
    // The request that lost gives back the storage it had set aside.
    expect(await db.uploadReservation.count()).toBe(0);
  });

  it('plays an uploaded voice note on one comment only', async () => {
    const { owner, video, version } = await seedVersion();
    signedInAs(owner);
    await upload({ url: VOICE, kind: 'audio', videoId: video.id, userId: owner.id });

    const first = await comment(version.id, { voiceUrl: VOICE, voiceDuration: 3 });
    const second = await comment(version.id, { voiceUrl: VOICE, voiceDuration: 3 });
    const asAsset = await attachAsset(video.id, 'R2_AUDIO', VOICE);

    expect(first.status).toBe(201);
    expect(second.status).toBe(400);
    expect(asAsset.status).toBe(400);
    expect(await db.comment.count()).toBe(1);
  });

  it('does not let an image already on a comment become a second asset', async () => {
    const { owner, video, version } = await seedVersion();
    signedInAs(owner);
    await upload({ videoId: video.id, userId: owner.id });

    expect(
      (await comment(version.id, { content: 'see attached', imageUrls: [IMAGE] })).status
    ).toBe(201);
    const assetsAfterComment = await db.videoAsset.count();

    expect((await attachAsset(video.id)).status).toBe(400);
    expect(await db.videoAsset.count()).toBe(assetsAfterComment);
  });
});

describe('an upload whose owner could not be recorded', () => {
  it('is taken out of storage again and reserves nothing', async () => {
    const { owner, video } = await seedVersion();
    signedInAs(owner);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db.mediaUpload, 'create').mockRejectedValueOnce(new Error('database unavailable'));
    const form = new FormData();
    form.set('image', new File([new Uint8Array(PNG)], 'shot.png', { type: 'image/png' }));
    form.set('videoId', video.id);

    const response = await callRoute(
      uploadImage,
      apiRequest('/api/upload/image', { headers: { 'content-length': '420' }, rawBody: form })
    );

    expect(response.status).toBe(500);
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys[0]).toMatch(/^images\/[0-9a-f-]{36}\.png$/);
    expect(await db.mediaUpload.count()).toBe(0);
    expect(await db.uploadReservation.count()).toBe(0);
  });
});

describe('deleting a comment', () => {
  it('leaves an image in storage while another row still points at it', async () => {
    const { owner, video, version } = await seedVersion();
    signedInAs(owner);
    const comment = await db.comment.create({
      data: {
        versionId: version.id,
        authorId: owner.id,
        content: 'two images',
        timestamp: 1,
        images: {
          create: [
            { url: IMAGE, position: 0 },
            { url: OTHER_IMAGE, position: 1 },
          ],
        },
      },
    });
    // The asset pane lists the first image as an asset of its own.
    await createVideoAsset({ videoId: video.id, billedUserId: owner.id, sourceUrl: IMAGE });

    const response = await callRoute(
      deleteComment,
      apiRequest(`/api/comments/${comment.id}`, { method: 'DELETE' }),
      { commentId: comment.id }
    );

    expect(response.status).toBe(200);
    expect(deletedKeys).toEqual([OTHER_IMAGE.replace('/api/upload/image/', 'images/')]);
  });
});

describe('deleteMediaFilesBestEffort', () => {
  it('removes a file nothing points at and forgets its upload record', async () => {
    await upload();

    const result = await deleteMediaFilesBestEffort([IMAGE]);

    expect(result.failed).toBe(0);
    expect(deletedKeys).toEqual(['images/11111111-2222-4333-8444-555555555555.png']);
    expect(await db.mediaUpload.count()).toBe(0);
  });

  it('keeps a voice note a comment still plays', async () => {
    const { owner, version } = await seedVersion();
    await db.comment.create({
      data: { versionId: version.id, authorId: owner.id, timestamp: 1, voiceUrl: VOICE },
    });

    await deleteMediaFilesBestEffort([VOICE]);

    expect(deletedKeys).toEqual([]);
  });

  it('sets aside the rows of a video that is itself being deleted', async () => {
    const { owner, video } = await seedVersion();
    await createVideoAsset({ videoId: video.id, billedUserId: owner.id, sourceUrl: IMAGE });

    await deleteMediaFilesBestEffort([IMAGE], undefined, { ignoreVideoIds: [video.id] });

    expect(deletedKeys).toEqual(['images/11111111-2222-4333-8444-555555555555.png']);
  });

  it('still keeps the file when a row outside that video points at it', async () => {
    const first = await seedVersion();
    const second = await seedVersion();
    await createVideoAsset({
      videoId: first.video.id,
      billedUserId: first.owner.id,
      sourceUrl: IMAGE,
    });
    await createVideoAsset({
      videoId: second.video.id,
      billedUserId: second.owner.id,
      sourceUrl: IMAGE,
    });

    await deleteMediaFilesBestEffort([IMAGE], undefined, { ignoreVideoIds: [first.video.id] });

    expect(deletedKeys).toEqual([]);
  });
});

describe('a thumbnail on a video that is not our own upload', () => {
  // The image route decides who may load a file from the rows that point at it,
  // so a row anybody can create must not be able to point at an upload.
  it('cannot name an uploaded image', async () => {
    const { owner, project } = await seedVersion();
    signedInAs(owner);

    const response = await callRoute(
      createVideo,
      apiRequest(`/api/projects/${project.id}/videos`, {
        body: {
          title: 'Borrowed thumbnail',
          videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          providerId: 'youtube',
          videoId: 'dQw4w9WgXcQ',
          thumbnailUrl: IMAGE,
        },
      }),
      { projectId: project.id }
    );

    expect(response.status).toBe(400);
    expect(await db.videoVersion.count({ where: { thumbnailUrl: IMAGE } })).toBe(0);
  });
});

describe('feedback screenshots', () => {
  function submit(screenshotUrls: string[]) {
    return callRoute(
      submitFeedback,
      apiRequest('/api/feedback', {
        body: {
          type: 'FEEDBACK',
          category: 'BUG',
          title: 'Something broke',
          message: 'It stopped working when I clicked the button.',
          screenshotUrls,
        },
      })
    );
  }

  it('accepts a screenshot the author just uploaded through the feedback form', async () => {
    const author = await createUser();
    signedInAs(author);
    await upload({ purpose: 'feedback', videoId: null, userId: author.id });

    const response = await submit([IMAGE]);

    expect(response.status).toBe(201);
    expect(await db.userFeedbackScreenshot.count({ where: { url: IMAGE } })).toBe(1);
  });

  it.each([
    ['an image nobody uploaded as feedback', {}],
    ['an image uploaded by someone else', { purpose: 'feedback' as const, videoId: null }],
    ['a comment attachment of their own', { self: true }],
  ])('refuses %s', async (_label, record) => {
    const author = await createUser();
    signedInAs(author);
    if ('self' in record) await upload({ userId: author.id });
    else if ('purpose' in record) await upload({ ...record, userId: 'someone-else' });

    const response = await submit([IMAGE]);

    expect(response.status).toBe(400);
    expect(await db.userFeedback.count()).toBe(0);
  });

  it('does not delete an image a comment still shows when the entry is removed', async () => {
    const { owner, version } = await seedVersion();
    const admin = await createUser({ email: 'admin@example.com' });
    vi.stubEnv('ADMIN_EMAILS', 'admin@example.com');
    const entry = await db.userFeedback.create({
      data: {
        userId: owner.id,
        type: 'FEEDBACK',
        category: 'BUG',
        title: 'Old entry',
        message: 'Created before screenshots were tied to their uploader.',
        screenshots: { create: [{ url: IMAGE }, { url: OTHER_IMAGE }] },
      },
    });
    await db.comment.create({
      data: {
        versionId: version.id,
        authorId: owner.id,
        timestamp: 1,
        images: { create: [{ url: IMAGE, position: 0 }] },
      },
    });
    signedInAs({ ...admin, isAdmin: true });

    const response = await callRoute(
      deleteFeedback,
      apiRequest(`/api/admin/feedback/${entry.id}`, {
        method: 'DELETE',
        headers: { origin: 'http://localhost:3000' },
      }),
      { feedbackId: entry.id }
    );

    expect(response.status).toBe(200);
    expect(await readData(response)).toBeTruthy();
    expect(deletedKeys).toEqual([OTHER_IMAGE.replace('/api/upload/image/', 'images/')]);
  });
});
