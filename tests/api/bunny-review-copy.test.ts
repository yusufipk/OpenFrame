import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_RESERVATION_PURPOSES } from '@/lib/storage-quota';
import { createUploadReservation } from '../factories';
import { db } from '@/lib/db';
import { POST as init } from '@/app/api/projects/[projectId]/videos/bunny-init/route';
import { GET as playback } from '@/app/api/versions/[versionId]/playback/route';
import { createBunnyUploadToken } from '@/lib/bunny-upload-token';
import { createPresignedVideoPutUrl, headVideoObject, signReviewCopy } from '@/lib/r2';
import { createShareSessionValue, getShareSessionCookieName } from '@/lib/share-session';
import { apiRequest, callRoute, readData } from '../helpers/request';
import { signedInAs, signedOut } from '../helpers/session';
import { createUser, seedProject, createVersion, createVideo, createShareLink } from '../factories';

vi.mock('@/lib/r2', async (original) => ({
  ...(await original<typeof import('@/lib/r2')>()),
  createPresignedVideoPutUrl: vi.fn(async () => 'https://storage.test/put'),
  headVideoObject: vi.fn(async () => ({ contentType: 'video/mp4', contentLength: BigInt(8000) })),
  signReviewCopy: vi.fn(async () => 'https://storage.test/preview'),
}));
const videoId = 'private-bunny-001';
beforeEach(() => {
  for (const [name, value] of Object.entries({
    BUNNY_UPLOAD_TOKEN_SECRET: 'local-fixture',
    BUNNY_STREAM_API_KEY: 'test-key',
    BUNNY_STREAM_LIBRARY_ID: '1',
    BUNNY_CDN_URL: 'https://test.b-cdn.net',
    OPENFRAME_ENABLE_BUNNY_UPLOADS: 'true',
    OPENFRAME_ENABLE_S3_VIDEO_UPLOADS: 'false',
    R2_BUCKET_NAME: 'test',
    R2_ENDPOINT: 'https://storage.test',
    R2_ACCESS_KEY_ID: 'test-id',
    R2_SECRET_ACCESS_KEY: 'test-key',
  }))
    vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
async function setup() {
  const { owner, project } = await seedProject({ visibility: 'PRIVATE' });
  const video = await createVideo({ projectId: project.id });
  const grant = (bytes = 8000000000, reservationId?: string) =>
    createBunnyUploadToken({
      userId: owner.id,
      projectId: project.id,
      videoId,
      targetVideoId: video.id,
      declaredSizeBytes: BigInt(bytes),
      reservationId,
    });
  const put = (token: string, bytes = 8000, id = videoId) =>
    callRoute(
      init,
      apiRequest('/api/projects/' + project.id + '/videos/bunny-init', {
        body: { videoId: id, uploadToken: token, previewSizeBytes: bytes },
      }),
      { projectId: project.id }
    );
  const attach = async () => {
    const version = await createVersion({
      providerId: 'bunny',
      providerVideoId: videoId,
      videoParentId: video.id,
    });
    return db.videoVersion.update({
      where: { id: version.id },
      data: { sizeBytes: BigInt(8000000000) },
    });
  };
  return { owner, project, video, grant, put, attach };
}
describe('temporary review copies', () => {
  it('stops issuing upload URLs as soon as a reserved upload is cancelled', async () => {
    const { owner, grant, put } = await setup();
    signedInAs(owner);
    const reservation = await createUploadReservation({
      billedUserId: owner.id,
      sizeBytes: BigInt(8000000000),
      purpose: UPLOAD_RESERVATION_PURPOSES.BUNNY,
    });
    const token = grant(8000000000, reservation.id);
    expect((await put(token)).status).toBe(200);
    await db.uploadReservation.delete({ where: { id: reservation.id } });
    expect((await put(token)).status).toBe(409);
    expect(createPresignedVideoPutUrl).toHaveBeenCalledOnce();
  });
  it('uses the saved opt-in when a metered upload consumes its reservation', async () => {
    const { owner, project, video, grant, put } = await setup();
    signedInAs(owner);
    const reservation = await createUploadReservation({
      billedUserId: owner.id,
      sizeBytes: BigInt(8000000000),
      purpose: UPLOAD_RESERVATION_PURPOSES.BUNNY,
    });
    const token = grant(8000000000, reservation.id);
    const { POST: save } =
      await import('@/app/api/projects/[projectId]/videos/[videoId]/versions/route');
    const saved = await callRoute(
      save,
      apiRequest('/api/projects/' + project.id + '/videos/' + video.id + '/versions', {
        body: {
          providerId: 'bunny',
          providerVideoId: videoId,
          videoUrl: 'https://iframe.mediadelivery.net/embed/1/' + videoId,
          uploadToken: token,
          reviewCopyRequested: true,
        },
      }),
      { projectId: project.id, videoId: video.id }
    );
    expect(saved.status).toBe(201);
    expect(await db.uploadReservation.count({ where: { id: reservation.id } })).toBe(0);
    expect((await put(token)).status).toBe(200);
  });
  it('requires the uploading user, matching grant, and a bounded preview for a large upload', async () => {
    const { put, grant, owner, attach } = await setup();
    const token = grant();
    signedOut();
    expect((await put(token)).status).toBe(401);
    signedInAs(await createUser());
    expect((await put(token)).status).toBe(403);
    signedInAs(owner);
    expect((await put(token, 123, 'different-video')).status).toBe(403);
    expect((await put(grant(7000000000))).status).toBe(403);
    for (const size of [0, 805306369, 1.25]) expect((await put(token, size)).status).toBe(400);
    expect(createPresignedVideoPutUrl).not.toHaveBeenCalled();
    const ok = await put(token);
    expect(ok.status).toBe(200);
    expect(await readData(ok)).toEqual({ presignedPutUrl: 'https://storage.test/put' });
    expect(createPresignedVideoPutUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^videos\/review-previews\/[a-f0-9]{64}\.mp4$/),
      'video/mp4',
      BigInt(8000),
      900
    );
    const version = await attach();
    expect((await put(token)).status).toBe(409);
    expect(await db.videoVersion.count({ where: { id: version.id } })).toBe(1);
    expect(createPresignedVideoPutUrl).toHaveBeenCalledOnce();
    await db.videoVersion.update({ where: { id: version.id }, data: { uploadedById: owner.id } });
    expect((await put(token)).status).toBe(409);
    expect(createPresignedVideoPutUrl).toHaveBeenCalledOnce();
    await db.videoVersion.update({
      where: { id: version.id },
      data: { reviewCopyRequested: true },
    });
    expect((await put(token)).status).toBe(200);
    await db.videoVersion.update({
      where: { id: version.id },
      data: { createdAt: new Date(Date.now() - 31 * 60000) },
    });
    expect((await put(token)).status).toBe(409);
  });
  it('signs the matching copy for an authorized viewer and never for a stranger', async () => {
    const { owner, project, video, put, grant, attach } = await setup();
    signedInAs(owner);
    expect((await put(grant())).status).toBe(200);
    const version = await attach();
    const get = (cookies?: Record<string, string>) =>
      callRoute(
        playback,
        apiRequest('/api/versions/' + version.id + '/playback', { method: 'GET', cookies }),
        { versionId: version.id }
      );
    signedOut();
    expect((await get()).status).toBe(404);
    signedInAs(await createUser());
    expect((await get()).status).toBe(404);
    expect(headVideoObject).not.toHaveBeenCalled();
    signedInAs(owner);
    const withoutConsent = await readData(await get());
    expect(withoutConsent.previewPending).toBeUndefined();
    expect(withoutConsent.previewUrl).toBeUndefined();
    expect(headVideoObject).not.toHaveBeenCalled();
    await db.videoVersion.update({
      where: { id: version.id },
      data: { reviewCopyRequested: true },
    });
    vi.mocked(headVideoObject).mockResolvedValueOnce(null);
    expect((await readData(await get())).previewPending).toBe(true);
    const ok = await get();
    const payload = await readData(ok);
    expect(payload.previewUrl).toBe('https://storage.test/preview');
    expect(payload.previewPending).toBeUndefined();
    expect(ok.headers.get('cache-control')).toContain('no-store');
    expect(signReviewCopy).toHaveBeenCalledWith(
      vi.mocked(createPresignedVideoPutUrl).mock.calls[0][0],
      21600
    );
    const link = await createShareLink({ projectId: project.id, videoId: video.id });
    signedOut();
    expect(
      (
        await readData(
          await get({
            [getShareSessionCookieName(video.id)]: createShareSessionValue(
              link.token,
              video.id,
              false
            ),
          })
        )
      ).previewUrl
    ).toBe('https://storage.test/preview');
    signedInAs(owner);
    vi.mocked(headVideoObject).mockRejectedValueOnce(new Error('storage offline'));
    const fallback = await readData(await get());
    expect(fallback.baseUrl).toContain(videoId);
    expect(fallback.previewUrl).toBeUndefined();
    await db.videoVersion.update({
      where: { id: version.id },
      data: { createdAt: new Date(Date.now() - 25 * 3600000) },
    });
    expect((await readData(await get())).previewUrl).toBeUndefined();
    expect(headVideoObject).toHaveBeenCalledTimes(4);
  });
});
