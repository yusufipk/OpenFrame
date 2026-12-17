// A direct upload to Bunny is admitted on the size the client declares, and the
// bytes never pass through this server. These tests pin what happens once the
// file that actually arrived can be measured: an upload larger than declared is
// removed, one smaller than declared stops being billed for the difference, and
// uploaders who cannot manage the video share a bounded part of the free storage.

import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { POST as bunnyWebhook } from '@/app/api/bunny/webhook/route';
import { POST as initProjectBunnyUpload } from '@/app/api/projects/[projectId]/videos/bunny-init/route';
import { POST as createVideoRoute } from '@/app/api/projects/[projectId]/videos/route';
import { notifyBunnyReady } from '@/lib/bunny-ready';
import {
  billableBunnySize,
  BunnyUploadRejectedError,
  checkBunnyUpload,
  exceedsDeclaredSize,
  recordBunnyUpload,
  settleBunnySizeForAttach,
} from '@/lib/bunny-upload-size';
import { getBunnyReportedBytesByVideo, getUserBunnyStorageBytes } from '@/lib/admin-stats';
import { reserveStorageQuota, UPLOAD_RESERVATION_PURPOSES } from '@/lib/storage-quota';
import { apiRequest, callRoute, readData, readError } from '../helpers/request';
import { signedInAs } from '../helpers/session';
import {
  createSubscribedUser,
  createUploadReservation,
  createVersion,
  createVideoAsset,
  seedProject,
  seedVersion,
} from '../factories';

vi.mock('@/lib/bunny-ready', async (original) => ({
  ...(await original<typeof import('@/lib/bunny-ready')>()),
  notifyBunnyReady: vi.fn(),
}));

const MIB = BigInt(1024 * 1024);
const GIB = MIB * BigInt(1024);
const GUID = 'bunnyvideo-size-abcdefgh';

/** What Bunny's CDN and API were asked, and what the CDN says the original weighs. */
let originalBytes: bigint | null;
let deletedGuids: string[];
let createdGuids: number;
/** Runs while the size is being read, where a webhook for the same upload can land. */
let whileMeasuring: (() => Promise<unknown>) | null;

beforeEach(() => {
  whileMeasuring = null;
  originalBytes = null;
  deletedGuids = [];
  createdGuids = 0;
  vi.stubEnv('OPENFRAME_ENABLE_STRIPE', 'true');
  vi.stubEnv('OPENFRAME_ENABLE_BUNNY_UPLOADS', 'true');
  vi.stubEnv('BUNNY_STREAM_API_KEY', 'test-bunny-key');
  vi.stubEnv('BUNNY_STREAM_LIBRARY_ID', '42');
  vi.stubEnv('BUNNY_STREAM_READ_ONLY_KEY', 'read-only');
  vi.stubEnv('BUNNY_UPLOAD_TOKEN_SECRET', 'test-bunny-upload-token-secret');
  vi.stubEnv('BUNNY_CDN_URL', 'https://vz-test.b-cdn.net');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://vz-test.b-cdn.net/')) {
        await whileMeasuring?.();
        if (originalBytes === null) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: { 'content-length': originalBytes.toString() },
        });
      }
      if (init?.method === 'DELETE') {
        deletedGuids.push(url.split('/').pop() ?? '');
        return new Response(null, { status: 200 });
      }
      createdGuids += 1;
      return new Response(JSON.stringify({ guid: `bunnyvideo-${createdGuids}-abcdefgh` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function track(declaredSizeBytes: bigint, overrides: { reservationId?: string | null } = {}) {
  return recordBunnyUpload({
    videoId: GUID,
    billedUserId: 'owner-1',
    declaredSizeBytes,
    reservationId: overrides.reservationId ?? null,
  });
}

describe('exceedsDeclaredSize', () => {
  it('allows the declared size and a little slack over it', () => {
    const declared = BigInt(500) * MIB;

    expect(exceedsDeclaredSize(declared, declared)).toBe(false);
    expect(exceedsDeclaredSize(declared + MIB, declared)).toBe(false);
    expect(exceedsDeclaredSize(declared + BigInt(5) * MIB, declared)).toBe(false);
  });

  it('refuses a file meaningfully larger than declared', () => {
    expect(exceedsDeclaredSize(BigInt(10) * GIB, BigInt(1))).toBe(true);
    expect(exceedsDeclaredSize(BigInt(520) * MIB, BigInt(500) * MIB)).toBe(true);
  });
});

describe('checkBunnyUpload', () => {
  it('leaves an upload it has no record of alone', async () => {
    originalBytes = BigInt(50) * GIB;

    expect(await checkBunnyUpload('untracked-video-id')).toEqual({
      verdict: 'ok',
      settledSizeBytes: null,
    });
    expect(deletedGuids).toEqual([]);
  });

  it('decides nothing while the stored file cannot be measured', async () => {
    await track(BigInt(100) * MIB);

    expect((await checkBunnyUpload(GUID)).verdict).toBe('unknown');
    expect(deletedGuids).toEqual([]);
  });

  it('accepts a file that is the size it was declared', async () => {
    await track(BigInt(100) * MIB);
    originalBytes = BigInt(100) * MIB;

    expect((await checkBunnyUpload(GUID)).verdict).toBe('ok');
    expect(deletedGuids).toEqual([]);
  });

  it('removes a file larger than declared, with the hold it was admitted on', async () => {
    const hold = await createUploadReservation({
      billedUserId: 'owner-1',
      sizeBytes: BigInt(1),
      purpose: UPLOAD_RESERVATION_PURPOSES.BUNNY,
    });
    await track(BigInt(1), { reservationId: hold.id });
    originalBytes = BigInt(40) * GIB;

    expect((await checkBunnyUpload(GUID)).verdict).toBe('rejected');

    expect(deletedGuids).toEqual([GUID]);
    expect(await db.uploadReservation.count()).toBe(0);
    expect(
      (await db.bunnyUpload.findUniqueOrThrow({ where: { videoId: GUID } })).rejectedAt
    ).toBeInstanceOf(Date);
  });

  it('keeps answering rejected, and retries the removal only for a webhook', async () => {
    await track(BigInt(1));
    originalBytes = BigInt(40) * GIB;
    await checkBunnyUpload(GUID);
    deletedGuids.length = 0;
    // Even if the file later reads as small, the upload stays refused.
    originalBytes = BigInt(1);

    expect((await checkBunnyUpload(GUID)).verdict).toBe('rejected');
    expect(deletedGuids).toEqual([]);

    expect((await checkBunnyUpload(GUID, { fromWebhook: true })).verdict).toBe('rejected');
    expect(deletedGuids).toEqual([GUID]);
  });

  it('bills the measured size once Bunny has finished with a file smaller than declared', async () => {
    const { owner, video } = await seedVersion();
    const declared = BigInt(2) * GIB;
    const version = await createVersion({
      videoParentId: video.id,
      versionNumber: 2,
      providerId: 'bunny',
      providerVideoId: GUID,
      sizeBytes: declared,
    });
    const asset = await createVideoAsset({
      videoId: video.id,
      billedUserId: owner.id,
      provider: 'BUNNY',
      kind: 'VIDEO',
      providerVideoId: GUID,
      sizeBytes: declared,
    });
    await track(declared);
    originalBytes = BigInt(3) * MIB;

    // Mid-upload the declared size is what keeps the quota honest, so nothing moves.
    expect(await checkBunnyUpload(GUID, { fromWebhook: true })).toEqual({
      verdict: 'ok',
      settledSizeBytes: null,
    });
    expect((await db.videoVersion.findUniqueOrThrow({ where: { id: version.id } })).sizeBytes).toBe(
      declared
    );

    expect(await checkBunnyUpload(GUID, { fromWebhook: true, finished: true })).toEqual({
      verdict: 'ok',
      settledSizeBytes: BigInt(3) * MIB,
    });
    expect((await db.videoVersion.findUniqueOrThrow({ where: { id: version.id } })).sizeBytes).toBe(
      BigInt(3) * MIB
    );
    expect((await db.videoAsset.findUniqueOrThrow({ where: { id: asset.id } })).sizeBytes).toBe(
      BigInt(3) * MIB
    );
  });

  it('hands a row attached after the fact the measured size, not the declared one', async () => {
    await track(BigInt(2) * GIB);
    originalBytes = BigInt(3) * MIB;
    await checkBunnyUpload(GUID, { fromWebhook: true, finished: true });
    originalBytes = null;

    const check = await checkBunnyUpload(GUID);

    expect(billableBunnySize(BigInt(2) * GIB, check)).toBe(BigInt(3) * MIB);
    expect(billableBunnySize(BigInt(2) * GIB, { verdict: 'unknown', settledSizeBytes: null })).toBe(
      BigInt(2) * GIB
    );
  });
});

describe('the Bunny webhook', () => {
  function send(status: number, guid = GUID) {
    const raw = JSON.stringify({
      VideoLibraryId: 42,
      VideoGuid: guid,
      Status: status,
      IsLiveStreamWebhook: false,
    });
    return bunnyWebhook(
      apiRequest('/api/bunny/webhook', {
        method: 'POST',
        rawBody: raw,
        headers: {
          'X-BunnyStream-Signature-Version': 'v1',
          'X-BunnyStream-Signature-Algorithm': 'hmac-sha256',
          'X-BunnyStream-Signature': createHmac('sha256', 'read-only').update(raw).digest('hex'),
        },
      })
    );
  }

  it('removes an oversized upload as soon as Bunny reports it, and wakes nobody', async () => {
    await track(BigInt(1));
    originalBytes = BigInt(40) * GIB;

    expect((await send(1)).status).toBe(200);
    expect(deletedGuids).toEqual([GUID]);

    // The finished event for a removed video must not tell a viewer it is ready.
    expect((await send(3)).status).toBe(200);
    expect(notifyBunnyReady).not.toHaveBeenCalled();
  });

  it('wakes viewers for an honest upload', async () => {
    await track(BigInt(100) * MIB);
    originalBytes = BigInt(100) * MIB;

    expect((await send(3)).status).toBe(200);

    expect(deletedGuids).toEqual([]);
    expect(notifyBunnyReady).toHaveBeenCalledExactlyOnceWith(GUID);
  });

  it('still answers 200 when the size check itself fails', async () => {
    await track(BigInt(100) * MIB);
    vi.spyOn(db.bunnyUpload, 'findUnique').mockRejectedValueOnce(new Error('database is away'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await send(3)).status).toBe(200);
    expect(notifyBunnyReady).toHaveBeenCalledExactlyOnceWith(GUID);
  });
});

describe('attaching a Bunny upload', () => {
  async function initAndAttach(declared: bigint, actual: bigint | null) {
    const { owner, project } = await seedProject({ ownerUser: await createSubscribedUser() });
    signedInAs(owner);
    const init = await callRoute(
      initProjectBunnyUpload,
      apiRequest(`/api/projects/${project.id}/videos/bunny-init`, {
        body: { title: 'A clip', sizeBytes: declared.toString() },
      }),
      { projectId: project.id }
    );
    const grant = await readData(init);
    originalBytes = actual;
    const response = await callRoute(
      createVideoRoute,
      apiRequest(`/api/projects/${project.id}/videos`, {
        body: {
          title: 'A clip',
          videoUrl: grant.videoUrl,
          providerId: 'bunny',
          videoId: grant.videoId,
          uploadToken: grant.uploadToken,
        },
      }),
      { projectId: project.id }
    );
    return { response, grant, owner };
  }

  it('records what the upload declared when it is opened', async () => {
    const { grant, owner } = await initAndAttach(BigInt(100) * MIB, null);

    expect(
      await db.bunnyUpload.findUniqueOrThrow({ where: { videoId: grant.videoId } })
    ).toMatchObject({ billedUserId: owner.id, declaredSizeBytes: BigInt(100) * MIB });
  });

  it('attaches an upload that is the size it declared', async () => {
    const { response } = await initAndAttach(BigInt(100) * MIB, BigInt(100) * MIB);

    expect(response.status).toBe(201);
    expect(
      (await db.videoVersion.findFirstOrThrow({ where: { providerId: 'bunny' } })).sizeBytes
    ).toBe(BigInt(100) * MIB);
  });

  it('refuses an upload that turned out larger, and leaves nothing behind', async () => {
    const { response, grant } = await initAndAttach(BigInt(1), BigInt(40) * GIB);

    expect(response.status).toBe(400);
    expect(await readError(response)).toContain('larger than the size');
    expect(await db.video.count()).toBe(0);
    expect(await db.uploadReservation.count()).toBe(0);
    expect(deletedGuids).toEqual([grant.videoId]);
  });

  // The size is read before the transaction that writes the row. A webhook that
  // lands in between has already updated every row it could find.
  it('refuses an upload a webhook rejected after its size was read', async () => {
    whileMeasuring = () =>
      db.bunnyUpload.updateMany({ data: { rejectedAt: new Date(), reservationId: null } });

    const { response } = await initAndAttach(BigInt(100) * MIB, null);

    expect(response.status).toBe(400);
    expect(await readError(response)).toContain('larger than the size');
    expect(await db.video.count()).toBe(0);
    expect(await db.videoVersion.count()).toBe(0);
  });

  it('records the measured size when a webhook settled it after the size was read', async () => {
    whileMeasuring = () =>
      db.bunnyUpload.updateMany({ data: { settledSizeBytes: BigInt(30) * MIB } });

    const { response } = await initAndAttach(BigInt(100) * MIB, null);

    expect(response.status).toBe(201);
    expect(
      (await db.videoVersion.findFirstOrThrow({ where: { providerId: 'bunny' } })).sizeBytes
    ).toBe(BigInt(30) * MIB);
  });

  it('stops billing a row that was attached before the file turned out too large', async () => {
    const { response, grant, owner } = await initAndAttach(BigInt(100) * MIB, null);
    expect(response.status).toBe(201);
    await createVideoAsset({
      videoId: (await db.video.findFirstOrThrow()).id,
      billedUserId: owner.id,
      provider: 'BUNNY',
      providerVideoId: grant.videoId,
      sizeBytes: BigInt(100) * MIB,
    });

    originalBytes = BigInt(40) * GIB;
    expect((await checkBunnyUpload(grant.videoId, { fromWebhook: true })).verdict).toBe('rejected');

    expect(deletedGuids).toEqual([grant.videoId]);
    expect(
      (await db.videoVersion.findFirstOrThrow({ where: { providerId: 'bunny' } })).sizeBytes
    ).toBe(BigInt(0));
    expect(
      (await db.videoAsset.findFirstOrThrow({ where: { providerVideoId: grant.videoId } }))
        .sizeBytes
    ).toBe(BigInt(0));
  });

  it('removes the Bunny video again when the upload cannot be written down', async () => {
    const { owner, project } = await seedProject({ ownerUser: await createSubscribedUser() });
    signedInAs(owner);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db.bunnyUpload, 'create').mockRejectedValueOnce(new Error('database is away'));

    const response = await callRoute(
      initProjectBunnyUpload,
      apiRequest(`/api/projects/${project.id}/videos/bunny-init`, {
        body: { title: 'A clip', sizeBytes: (BigInt(100) * MIB).toString() },
      }),
      { projectId: project.id }
    );

    expect(response.status).toBe(500);
    expect(deletedGuids).toEqual(['bunnyvideo-1-abcdefgh']);
    expect(await db.uploadReservation.count()).toBe(0);
  });
});

describe('settleBunnySizeForAttach', () => {
  const settle = (sizeBytes: bigint) =>
    db.$transaction((tx) => settleBunnySizeForAttach(tx, GUID, sizeBytes));

  it('keeps the size it was given for an upload with no record or no measurement', async () => {
    expect(await settle(BigInt(100) * MIB)).toBe(BigInt(100) * MIB);

    await track(BigInt(100) * MIB);

    expect(await settle(BigInt(100) * MIB)).toBe(BigInt(100) * MIB);
  });

  it('takes the measured size once it is smaller, and never a larger one', async () => {
    await track(BigInt(100) * MIB);
    await db.bunnyUpload.update({
      where: { videoId: GUID },
      data: { settledSizeBytes: BigInt(40) * MIB },
    });

    expect(await settle(BigInt(100) * MIB)).toBe(BigInt(40) * MIB);
    expect(await settle(BigInt(10) * MIB)).toBe(BigInt(10) * MIB);
  });

  it('throws for an upload that was rejected', async () => {
    await track(BigInt(100) * MIB);
    await db.bunnyUpload.update({ where: { videoId: GUID }, data: { rejectedAt: new Date() } });

    await expect(settle(BigInt(100) * MIB)).rejects.toBeInstanceOf(BunnyUploadRejectedError);
  });
});

describe('uploads from people who cannot manage the video', () => {
  async function reserve(ownerId: string, sizeBytes: bigint, outsider: boolean) {
    return reserveStorageQuota(
      ownerId,
      sizeBytes,
      UPLOAD_RESERVATION_PURPOSES.BUNNY,
      undefined,
      null,
      { outsider }
    );
  }

  it('may hold half of the free storage between them, and no more', async () => {
    // A trial account: 3 GiB in all.
    const { owner } = await seedProject();

    expect('reservationId' in (await reserve(owner.id, GIB, true))).toBe(true);
    const refused = await reserve(owner.id, GIB, true);

    expect('error' in refused).toBe(true);
    if ('error' in refused) {
      expect(refused.error.status).toBe(507);
      expect((await refused.error.json()).error).toContain('Too many uploads are waiting');
    }
    expect(await db.uploadReservation.count({ where: { outsider: true } })).toBe(1);
  });

  it('leaves the owner the rest', async () => {
    const { owner } = await seedProject();
    await reserve(owner.id, GIB, true);

    expect('reservationId' in (await reserve(owner.id, GIB, false))).toBe(true);
    expect(await db.uploadReservation.count({ where: { outsider: false } })).toBe(1);
  });

  it('gets room back when a hold lapses', async () => {
    const { owner } = await seedProject();
    await reserve(owner.id, GIB, true);
    await db.uploadReservation.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });

    expect('reservationId' in (await reserve(owner.id, GIB, true))).toBe(true);
  });

  // An asset row is charged at its declared size from the moment it is attached,
  // and it can be attached without the file ever being sent. What Bunny does not
  // hold for such a row counts as still pending for the people who opened it.
  describe('an asset attached before, or instead of, the file', () => {
    async function attachedAsset(outsider: boolean) {
      const { owner, video } = await seedVersion();
      await db.bunnyUpload.create({
        data: {
          videoId: GUID,
          billedUserId: owner.id,
          declaredSizeBytes: GIB,
          reservationId: null,
          outsider,
        },
      });
      await createVideoAsset({
        videoId: video.id,
        billedUserId: owner.id,
        kind: 'VIDEO',
        provider: 'BUNNY',
        providerVideoId: GUID,
        sizeBytes: GIB,
      });
      // The row is billed in full either way.
      vi.mocked(getUserBunnyStorageBytes).mockResolvedValueOnce(Number(GIB));
      return owner;
    }

    it('counts against the outsiders’ share while Bunny holds nothing for it', async () => {
      const owner = await attachedAsset(true);
      vi.mocked(getBunnyReportedBytesByVideo).mockResolvedValueOnce({});

      const refused = await reserve(owner.id, GIB, true);

      expect('error' in refused).toBe(true);
      if ('error' in refused) {
        expect((await refused.error.json()).error).toContain('Too many uploads are waiting');
      }
    });

    it('counts only the part that is missing', async () => {
      const owner = await attachedAsset(true);
      vi.mocked(getBunnyReportedBytesByVideo).mockResolvedValueOnce({ [GUID]: Number(GIB) });

      expect('reservationId' in (await reserve(owner.id, GIB, true))).toBe(true);
    });

    it('is not held against outsiders when somebody on the team opened the upload', async () => {
      const owner = await attachedAsset(false);
      vi.mocked(getBunnyReportedBytesByVideo).mockResolvedValueOnce({});

      expect('reservationId' in (await reserve(owner.id, GIB, true))).toBe(true);
    });

    it('is left out when Bunny’s figures cannot be read', async () => {
      const owner = await attachedAsset(true);
      vi.mocked(getBunnyReportedBytesByVideo).mockResolvedValueOnce(null);

      expect('reservationId' in (await reserve(owner.id, GIB, true))).toBe(true);
    });
  });
});
