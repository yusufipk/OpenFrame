// A live review room has a fixed number of seats. A seat belongs to a socket
// that connected, so asking to join without ever connecting must not hold one.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { POST } from '@/app/api/videos/[videoId]/live-review/route';
import { LIVE_MAX_PARTICIPANTS } from '@/lib/live-review/protocol';
import { addProjectMember, createUser, seedVersion } from '../factories';
import { apiRequest, callRoute, readData, readError } from '../helpers/request';
import { signedInAs } from '../helpers/session';

const origin = { origin: 'http://localhost:3000' };

beforeEach(() => {
  vi.stubEnv('OPENFRAME_ENABLE_LIVE_REVIEW', 'true');
  vi.stubEnv('LIVE_REVIEW_SECRET', 'test-live-secret');
  vi.stubEnv('LIVE_REVIEW_INTERNAL_URL', 'http://live-review:3101');
  vi.stubEnv('LIVE_REVIEW_PUBLIC_URL', 'ws://localhost:3101/ws');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 }))
  );
});
afterEach(() => vi.unstubAllGlobals());

function call(videoId: string, body: object) {
  return callRoute(
    POST,
    apiRequest(`/api/videos/${videoId}/live-review`, { body, headers: origin }),
    {
      videoId,
    }
  );
}

async function startRoom() {
  const fixture = await seedVersion({ providerId: 'r2' });
  signedInAs(fixture.owner);
  const response = await call(fixture.video.id, { action: 'start', versionId: fixture.version.id });
  expect(response.status).toBe(200);
  const { sessionId } = await readData<{ sessionId: string }>(response);
  const member = await createUser();
  await addProjectMember({ projectId: fixture.project.id, userId: member.id });
  return { ...fixture, sessionId, member };
}

/** Somebody else in the room: `connected` means their socket redeemed its ticket. */
async function seat(sessionId: string, n: number, options: { connected: boolean }) {
  const participant = await db.liveReviewParticipant.create({
    data: {
      sessionId,
      guestIdentityId: `guest-${n}`,
      name: `Guest ${n}`,
      lastSeenAt: new Date(),
      createdAt: new Date(Date.now() - 20_000),
    },
  });
  await db.liveReviewTicket.create({
    data: {
      tokenHash: `ticket-${sessionId}-${n}`,
      sessionId,
      participantId: participant.id,
      expiresAt: new Date(Date.now() + 30_000),
      usedAt: options.connected ? new Date() : null,
    },
  });
}

describe('live review seats', () => {
  it('turns a newcomer away when every seat is held by a connected participant', async () => {
    const room = await startRoom();
    for (let n = 1; n < LIVE_MAX_PARTICIPANTS; n++) {
      await seat(room.sessionId, n, { connected: true });
    }
    signedInAs(room.member);

    const response = await call(room.video.id, { action: 'join', versionId: room.version.id });

    expect(response.status).toBe(409);
    expect(await readError(response)).toBe('Live review is full');
  });

  it('does not keep a seat for a join that never opened its socket', async () => {
    const room = await startRoom();
    for (let n = 1; n < LIVE_MAX_PARTICIPANTS; n++) {
      await seat(room.sessionId, n, { connected: false });
    }
    signedInAs(room.member);

    const response = await call(room.video.id, { action: 'join', versionId: room.version.id });

    expect(response.status).toBe(200);
  });

  it('holds a seat for the few seconds between the join and the socket opening', async () => {
    const room = await startRoom();
    for (let n = 1; n < LIVE_MAX_PARTICIPANTS; n++) {
      await seat(room.sessionId, n, { connected: false });
    }
    await db.liveReviewParticipant.updateMany({
      where: { sessionId: room.sessionId },
      data: { createdAt: new Date() },
    });
    signedInAs(room.member);

    const response = await call(room.video.id, { action: 'join', versionId: room.version.id });

    expect(response.status).toBe(409);
  });

  it('gives one viewer half the room at most, and leaves the rest for other people', async () => {
    const room = await startRoom();
    const ownShare = LIVE_MAX_PARTICIPANTS / 2;
    signedInAs(room.member);
    const join = () => call(room.video.id, { action: 'join', versionId: room.version.id });

    const statuses: number[] = [];
    for (let n = 0; n <= ownShare; n++) statuses.push((await join()).status);

    expect(statuses).toEqual([...Array.from({ length: ownShare }, () => 200), 409]);
    expect(
      await db.liveReviewParticipant.count({
        where: { sessionId: room.sessionId, userId: room.member.id },
      })
    ).toBe(ownShare);
    const another = await createUser();
    await addProjectMember({ projectId: room.project.id, userId: another.id });
    signedInAs(another);
    expect((await join()).status).toBe(200);
  });

  it('limits how often one address can ask for a new seat, but not a return to its own', async () => {
    const room = await startRoom();
    signedInAs(room.member);
    const first = await call(room.video.id, { action: 'join', versionId: room.version.id });
    const { participantId } = await readData<{ participantId: string }>(first);
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');

    const fresh: number[] = [];
    for (let n = 0; n < 13; n++) {
      fresh.push(
        (await call(room.video.id, { action: 'join', versionId: room.version.id })).status
      );
    }
    const back = await call(room.video.id, {
      action: 'join',
      versionId: room.version.id,
      participantId,
    });

    expect(fresh.slice(0, 12)).not.toContain(429);
    expect(fresh[12]).toBe(429);
    expect(back.status).toBe(200);
  });

  it('counts a join that names no seat as a new seat, whatever else it carries', async () => {
    const room = await startRoom();
    signedInAs(room.member);
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');

    const empty = await call(room.video.id, {
      action: 'join',
      versionId: room.version.id,
      participantId: '',
    });
    const statuses: number[] = [];
    for (let n = 0; n < 13; n++) {
      statuses.push(
        (
          await call(room.video.id, {
            action: 'start',
            versionId: room.version.id,
            participantId: 'not-a-seat',
          })
        ).status
      );
    }

    expect(empty.status).toBe(400);
    // Starting is held to the new-seat limit even with a participant id attached.
    expect(statuses[12]).toBe(429);
    expect(
      await db.liveReviewParticipant.count({
        where: { sessionId: room.sessionId, userId: room.member.id },
      })
    ).toBe(0);
  });

  it('makes a lapsed seat fit in the room again before handing out a ticket for it', async () => {
    const room = await startRoom();
    signedInAs(room.member);
    const first = await call(room.video.id, { action: 'join', versionId: room.version.id });
    const { participantId } = await readData<{ participantId: string }>(first);
    // The seat was never taken up by a socket and its few seconds have passed.
    await db.liveReviewParticipant.update({
      where: { id: participantId },
      data: { createdAt: new Date(Date.now() - 20_000) },
    });
    for (let n = 1; n < LIVE_MAX_PARTICIPANTS; n++) {
      await seat(room.sessionId, n, { connected: true });
    }
    const back = () =>
      call(room.video.id, { action: 'join', versionId: room.version.id, participantId });

    expect((await back()).status).toBe(409);

    await db.liveReviewParticipant.deleteMany({
      where: { sessionId: room.sessionId, guestIdentityId: 'guest-1' },
    });
    expect((await back()).status).toBe(200);
  });

  it('lets a connected participant come back for a new ticket while the room is full', async () => {
    const room = await startRoom();
    signedInAs(room.member);
    const first = await call(room.video.id, { action: 'join', versionId: room.version.id });
    const { participantId } = await readData<{ participantId: string }>(first);
    await db.liveReviewTicket.updateMany({
      where: { participantId },
      data: { usedAt: new Date() },
    });
    for (let n = 2; n < LIVE_MAX_PARTICIPANTS; n++) {
      await seat(room.sessionId, n, { connected: true });
    }

    const back = await call(room.video.id, {
      action: 'join',
      versionId: room.version.id,
      participantId,
    });

    expect(back.status).toBe(200);
  });
});
