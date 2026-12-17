import { afterEach, describe, expect, it, vi } from 'vitest';
import ShortSharePage, { generateMetadata } from '@/app/s/[token]/page';
import { ShareLinkBootstrap } from '@/components/share-link-bootstrap';
import { VideoPageContent } from '@/components/video-page-content';
import { db } from '@/lib/db';
import { createShareSessionValue, getShareSessionCookieName } from '@/lib/share-session';
import { createExpiredUser, createShareLink, seedVersion } from '../factories';

const cookies = vi.hoisted(() => new Map<string, { value: string }>());
vi.mock('next/headers', () => ({ cookies: async () => cookies }));
afterEach(() => {
  cookies.clear();
});

function openShortLink(token: string) {
  return ShortSharePage({ params: Promise.resolve({ token }) });
}

describe('short video share page', () => {
  it('uses the shared video instead of the site artwork for social cards', async () => {
    const { project, video, version } = await seedVersion({ providerId: 'r2' });
    const link = await createShareLink({ projectId: project.id, videoId: video.id });
    await db.videoVersion.update({
      where: { id: version.id },
      data: { thumbnailUrl: '/api/upload/image/12345678-1234-1234-1234-123456789abc.jpg' },
    });
    const metadata = await generateMetadata({ params: Promise.resolve({ token: link.token }) });
    expect(metadata.referrer).toBe('strict-origin');
    expect(metadata.openGraph?.title).toBe(video.title);
    expect(metadata.openGraph?.images).toEqual([
      expect.stringMatching(/^https?:\/\/[^/]+\/share-preview\//),
    ]);
    expect(metadata.twitter?.images).toEqual(metadata.openGraph?.images);
    expect(JSON.stringify(metadata)).not.toContain(link.token);
  });

  it.each(['VIEW', 'COMMENT'] as const)(
    'resolves a %s video token to the existing share bootstrap',
    async (permission) => {
      const scenario = await seedVersion({ visibility: 'PRIVATE' });
      const link = await createShareLink({
        projectId: scenario.project.id,
        videoId: scenario.video.id,
        permission,
        token: 'abcdefghijklmnop',
      });

      const element = await openShortLink(link.token);

      expect(element.type).toBe(ShareLinkBootstrap);
      expect(element.props).toMatchObject({ videoId: scenario.video.id, shareToken: link.token });
    }
  );

  it('reuses only the exact public link when two links share a video', async () => {
    const { project, video } = await seedVersion({ visibility: 'PRIVATE' });
    const scope = { projectId: project.id, videoId: video.id };
    const view = await createShareLink({ ...scope, permission: 'VIEW' });
    const comment = await createShareLink({ ...scope, permission: 'COMMENT' });
    cookies.set(getShareSessionCookieName(video.id), {
      value: createShareSessionValue(view.token, video.id, false),
    });

    const reload = await openShortLink(view.token);
    expect(reload.type).toBe(VideoPageContent);
    expect(reload.props).toMatchObject({ videoId: video.id, mode: 'watch' });
    const switched = await openShortLink(comment.token);
    expect(switched.type).toBe(ShareLinkBootstrap);
    expect(switched.props).toMatchObject({ videoId: video.id, shareToken: comment.token });
  });

  it('keeps the password gate even with a matching session', async () => {
    const scenario = await seedVersion({ visibility: 'PRIVATE' });
    const link = await createShareLink({
      projectId: scenario.project.id,
      videoId: scenario.video.id,
      permission: 'COMMENT',
      password: 'secret',
    });
    cookies.set(getShareSessionCookieName(scenario.video.id), {
      value: createShareSessionValue(link.token, scenario.video.id, true),
    });

    const element = await openShortLink(link.token);

    expect(element.type).toBe(ShareLinkBootstrap);
    expect(element.props).toMatchObject({ videoId: scenario.video.id, shareToken: link.token });
  });

  it('returns not found for unknown, expired, revoked and project-scoped tokens', async () => {
    const scenario = await seedVersion({ visibility: 'PRIVATE' });
    const expired = await createShareLink({
      projectId: scenario.project.id,
      videoId: scenario.video.id,
      expiresAt: new Date(Date.now() - 1000),
    });
    const revoked = await createShareLink({
      projectId: scenario.project.id,
      videoId: scenario.video.id,
      permission: 'COMMENT',
    });
    const projectScoped = await createShareLink({ projectId: scenario.project.id });
    await db.shareLink.delete({ where: { id: revoked.id } });

    for (const token of ['missing-token', expired.token, revoked.token, projectScoped.token]) {
      await expect(openShortLink(token)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    }
  });

  it('returns not found when the workspace owner lacks billing access', async () => {
    const expiredOwner = await createExpiredUser();
    const scenario = await seedVersion({ visibility: 'PRIVATE', ownerUser: expiredOwner });
    const link = await createShareLink({
      projectId: scenario.project.id,
      videoId: scenario.video.id,
      permission: 'VIEW',
    });

    await expect(openShortLink(link.token)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
  });
});
