// Ceilings on what one request, or one thread, can make the server and every
// other reader pay for.

import { NextResponse } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { setGuestIdentityCookie } from '@/lib/guest-identity';
import { createShareSessionValue, getShareSessionCookieName } from '@/lib/share-session';
import {
  MAX_COMMENT_CHARS_PER_VERSION,
  MAX_COMMENTS_PER_VERSION,
  VERSION_THREAD_FULL_MESSAGE,
  versionThreadHasRoom,
} from '@/lib/comment-limits';
import { POST as createCommentRoute } from '@/app/api/versions/[versionId]/comments/route';
import { POST as importRoute } from '@/app/api/versions/[versionId]/comments/import/route';
import { GET as exportRoute } from '@/app/api/versions/[versionId]/comments/export/route';
import { PATCH as patchCommentRoute } from '@/app/api/comments/[commentId]/route';
import { PATCH as patchVideoRoute } from '@/app/api/projects/[projectId]/videos/[videoId]/route';
import { GET as billingRoute } from '@/app/api/billing/route';
import { apiRequest, callRoute, readData, readError } from '../helpers/request';
import { signedInAs, signedOut } from '../helpers/session';
import { createComment, createShareLink, createUser, seedVersion } from '../factories';

const LONGEST_COMMENT = 10_000;

function patch(commentId: string, body: unknown, cookies?: Record<string, string>) {
  return callRoute(
    patchCommentRoute,
    apiRequest(`/api/comments/${commentId}`, { method: 'PATCH', body, cookies }),
    { commentId }
  );
}

function post(versionId: string, body: unknown) {
  return callRoute(
    createCommentRoute,
    apiRequest(`/api/versions/${versionId}/comments`, { body }),
    {
      versionId,
    }
  );
}

/** Fills a thread without going through the route, which would take minutes. */
async function fillThread(versionId: string, count: number, charsEach: number) {
  const content = 'x'.repeat(charsEach);
  for (let offset = 0; offset < count; offset += 500) {
    await db.comment.createMany({
      data: Array.from({ length: Math.min(500, count - offset) }, () => ({
        versionId,
        guestName: 'Filler',
        content,
        timestamp: 1,
      })),
    });
  }
}

function guestIdentityCookie(identityId: string): Record<string, string> {
  const response = NextResponse.json({});
  setGuestIdentityCookie(response, identityId);
  const cookie = response.cookies.getAll()[0];
  return { [cookie.name]: cookie.value };
}

describe('editing a comment', () => {
  it('holds an edit to the same length a new comment is held to', async () => {
    const scenario = await seedVersion();
    const comment = await createComment({
      versionId: scenario.version.id,
      authorId: scenario.owner.id,
      content: 'short',
    });
    signedInAs(scenario.owner);

    const tooLong = await patch(comment.id, { content: 'x'.repeat(LONGEST_COMMENT + 1) });
    const notText = await patch(comment.id, { content: { length: 3 } });
    const atLimit = await patch(comment.id, { content: 'x'.repeat(LONGEST_COMMENT) });

    expect(tooLong.status).toBe(400);
    expect(await readError(tooLong)).toContain('10,000');
    expect(notText.status).toBe(400);
    expect(atLimit.status).toBe(200);
    expect(
      (await db.comment.findUniqueOrThrow({ where: { id: comment.id } })).content
    ).toHaveLength(LONGEST_COMMENT);
  });

  it('stops a guest editing their comment once the link no longer takes guests', async () => {
    const scenario = await seedVersion({ visibility: 'PRIVATE' });
    const link = await createShareLink({
      projectId: scenario.project.id,
      videoId: scenario.video.id,
      permission: 'COMMENT',
      allowGuests: true,
    });
    const comment = await createComment({
      versionId: scenario.version.id,
      guestName: 'Reviewer',
      guestEmail: 'reviewer@example.com',
      guestIdentityId: 'guest-1',
      content: 'first draft',
    });
    signedOut();
    const cookies = {
      ...guestIdentityCookie('guest-1'),
      [getShareSessionCookieName(scenario.video.id)]: createShareSessionValue(
        link.token,
        scenario.video.id,
        false
      ),
    };

    const whileOpen = await patch(comment.id, { content: 'second draft' }, cookies);
    expect(whileOpen.status).toBe(200);
    const body = await readData<Record<string, unknown>>(whileOpen);
    expect(body.content).toBe('second draft');
    // The edit response carries what the read routes carry, and no more.
    expect(body).not.toHaveProperty('guestEmail');
    expect(body).not.toHaveProperty('guestIdentityId');

    await db.shareLink.update({ where: { id: link.id }, data: { allowGuests: false } });
    expect((await patch(comment.id, { content: 'after guests off' }, cookies)).status).toBe(403);

    await db.shareLink.delete({ where: { id: link.id } });
    expect((await patch(comment.id, { content: 'after link gone' }, cookies)).status).toBe(403);

    expect((await db.comment.findUniqueOrThrow({ where: { id: comment.id } })).content).toBe(
      'second draft'
    );
  });
});

describe('the size of one version’s thread', () => {
  it('counts both the comments and their text', async () => {
    const scenario = await seedVersion();
    const versionId = scenario.version.id;
    await fillThread(versionId, 10, 100);

    expect(await versionThreadHasRoom(versionId, MAX_COMMENTS_PER_VERSION - 10, 0)).toBe(true);
    expect(await versionThreadHasRoom(versionId, MAX_COMMENTS_PER_VERSION - 9, 0)).toBe(false);
    expect(await versionThreadHasRoom(versionId, 1, MAX_COMMENT_CHARS_PER_VERSION - 1000)).toBe(
      true
    );
    expect(await versionThreadHasRoom(versionId, 1, MAX_COMMENT_CHARS_PER_VERSION - 999)).toBe(
      false
    );
  });

  it('refuses a new comment once the thread holds as many as one page load can carry', async () => {
    const scenario = await seedVersion();
    await fillThread(scenario.version.id, MAX_COMMENTS_PER_VERSION, 1);
    signedInAs(scenario.owner);

    const response = await post(scenario.version.id, { content: 'one more', timestamp: 1 });

    expect(response.status).toBe(400);
    expect(await readError(response)).toBe(VERSION_THREAD_FULL_MESSAGE);
    expect(await db.comment.count()).toBe(MAX_COMMENTS_PER_VERSION);
  });

  it('refuses a new comment once the text of the thread reaches its ceiling', async () => {
    const scenario = await seedVersion();
    await fillThread(
      scenario.version.id,
      MAX_COMMENT_CHARS_PER_VERSION / LONGEST_COMMENT,
      LONGEST_COMMENT
    );
    signedInAs(scenario.owner);

    const response = await post(scenario.version.id, { content: 'x', timestamp: 1 });

    expect(response.status).toBe(400);
    expect(await readError(response)).toBe(VERSION_THREAD_FULL_MESSAGE);
    // Another version of the same video has a thread of its own.
    const other = await seedVersion();
    signedInAs(other.owner);
    expect((await post(other.version.id, { content: 'x', timestamp: 1 })).status).toBe(201);
  });

  it('refuses an editor import that would overfill the thread, and writes none of it', async () => {
    const scenario = await seedVersion();
    await fillThread(scenario.version.id, MAX_COMMENTS_PER_VERSION - 1, 1);
    signedInAs(scenario.owner);

    const response = await callRoute(
      importRoute,
      apiRequest(`/api/versions/${scenario.version.id}/comments/import`, {
        body: {
          fps: '25',
          markers: [
            { startFrame: 25, durationFrames: 0, name: 'A', comments: 'first' },
            { startFrame: 50, durationFrames: 0, name: 'B', comments: 'second' },
          ],
        },
      }),
      { versionId: scenario.version.id }
    );

    expect(response.status).toBe(400);
    expect(await readError(response)).toBe(VERSION_THREAD_FULL_MESSAGE);
    expect(await db.comment.count()).toBe(MAX_COMMENTS_PER_VERSION - 1);
  });

  it('refuses an edit that would grow a full thread, and still takes one that shrinks it', async () => {
    const scenario = await seedVersion();
    await fillThread(
      scenario.version.id,
      MAX_COMMENT_CHARS_PER_VERSION / LONGEST_COMMENT,
      LONGEST_COMMENT
    );
    const comment = await createComment({
      versionId: scenario.version.id,
      authorId: scenario.owner.id,
      content: 'as posted',
    });
    signedInAs(scenario.owner);

    const longer = await patch(comment.id, { content: 'as posted, and then some' });
    const shorter = await patch(comment.id, { content: 'trimmed' });

    expect(longer.status).toBe(400);
    expect(await readError(longer)).toBe(VERSION_THREAD_FULL_MESSAGE);
    expect(shorter.status).toBe(200);
    expect((await db.comment.findUniqueOrThrow({ where: { id: comment.id } })).content).toBe(
      'trimmed'
    );
  });
});

describe('editing in a thread that already holds too many comments', () => {
  it('holds the edit to the text ceiling only', async () => {
    const scenario = await seedVersion();
    await fillThread(scenario.version.id, MAX_COMMENTS_PER_VERSION + 1, 1);
    const comment = await createComment({
      versionId: scenario.version.id,
      authorId: scenario.owner.id,
      content: 'typo',
    });
    signedInAs(scenario.owner);

    expect(await versionThreadHasRoom(scenario.version.id, 1, 0)).toBe(false);
    expect((await patch(comment.id, { content: 'typo, corrected' })).status).toBe(200);
    expect((await post(scenario.version.id, { content: 'new', timestamp: 1 })).status).toBe(400);
  });
});

describe('renaming a video', () => {
  function patchVideo(projectId: string, videoId: string, body: unknown) {
    return callRoute(
      patchVideoRoute,
      apiRequest(`/api/projects/${projectId}/videos/${videoId}`, { method: 'PATCH', body }),
      { projectId, videoId }
    );
  }

  it('holds a new title and description to the lengths a new video is held to', async () => {
    const { owner, project, video } = await seedVersion();
    signedInAs(owner);

    const longTitle = await patchVideo(project.id, video.id, { title: 'x'.repeat(201) });
    const longDescription = await patchVideo(project.id, video.id, {
      description: 'x'.repeat(5001),
    });
    const atLimit = await patchVideo(project.id, video.id, {
      title: 'x'.repeat(200),
      description: 'x'.repeat(5000),
    });

    expect(longTitle.status).toBe(400);
    expect(await readError(longTitle)).toContain('200');
    expect(longDescription.status).toBe(400);
    expect(await readError(longDescription)).toContain('5000');
    expect(atLimit.status).toBe(200);
    expect((await db.video.findUniqueOrThrow({ where: { id: video.id } })).title).toHaveLength(200);
  });

  it('still reorders a video whose saved title is longer than the cap', async () => {
    const { owner, project, video } = await seedVersion();
    const savedTitle = 'x'.repeat(300);
    await db.video.update({ where: { id: video.id }, data: { title: savedTitle } });
    signedInAs(owner);

    const response = await patchVideo(project.id, video.id, { title: savedTitle, position: 3 });

    expect(response.status).toBe(200);
    expect(await db.video.findUniqueOrThrow({ where: { id: video.id } })).toMatchObject({
      title: savedTitle,
      position: 3,
    });
  });
});

describe('exporting a thread', () => {
  it('offers CSV instead of laying out a PDF for more text than a PDF should hold', async () => {
    const scenario = await seedVersion();
    await fillThread(scenario.version.id, 41, LONGEST_COMMENT);
    signedInAs(scenario.owner);
    const request = (format: string) =>
      callRoute(
        exportRoute,
        apiRequest(`/api/versions/${scenario.version.id}/comments/export?format=${format}`),
        { versionId: scenario.version.id }
      );

    const pdf = await request('pdf');
    const csv = await request('csv');

    expect(pdf.status).toBe(400);
    expect(await readError(pdf)).toContain('CSV');
    expect(csv.status).toBe(200);
  });

  it('counts the names drawn beside the comments, not only their text', async () => {
    const scenario = await seedVersion();
    await db.comment.createMany({
      data: Array.from({ length: 4001 }, () => ({
        versionId: scenario.version.id,
        guestName: 'N'.repeat(100),
        content: 'x',
        timestamp: 1,
      })),
    });
    signedInAs(scenario.owner);

    const response = await callRoute(
      exportRoute,
      apiRequest(`/api/versions/${scenario.version.id}/comments/export?format=pdf`),
      { versionId: scenario.version.id }
    );

    expect(response.status).toBe(400);
    expect(await readError(response)).toContain('CSV');
  });

  it('still makes a PDF of an ordinary thread', async () => {
    const scenario = await seedVersion();
    await fillThread(scenario.version.id, 5, 200);
    signedInAs(scenario.owner);

    const response = await callRoute(
      exportRoute,
      apiRequest(`/api/versions/${scenario.version.id}/comments/export?format=pdf`),
      { versionId: scenario.version.id }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
  });
});

describe('reading the billing overview', () => {
  it('lets one account read it thirty times a minute and no more', async () => {
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');
    const user = await createUser();
    const other = await createUser();
    signedInAs(user);

    const statuses: number[] = [];
    for (let n = 0; n < 31; n++) statuses.push((await billingRoute()).status);

    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
    // The limit is the account's own, so nobody else is slowed down by it.
    signedInAs(other);
    expect((await billingRoute()).status).toBe(200);
  });
});
