import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { generateMetadata } from '@/app/s/[token]/page';
import { generateMetadata as watchMetadata } from '@/app/watch/[videoId]/page';
import { GET } from '@/app/share-preview/[linkId]/[signature]/route';
import { PATCH } from '@/app/api/projects/[projectId]/videos/[videoId]/share/route';
import { createShareLink, createUser, createVersion, seedVersion } from '../factories';
import { apiRequest, callRoute, readData } from '../helpers/request';
import { signedInAs, signedOut } from '../helpers/session';

const { proxy } = vi.hoisted(() => ({ proxy: vi.fn(async () => new Response('image')) }));
vi.mock('@/lib/r2-media-proxy', () => ({ proxyR2MediaObject: proxy }));

afterEach(() => vi.unstubAllEnvs());

async function setup() {
  const { owner, project, video, version } = await seedVersion({ visibility: 'PRIVATE' });
  const params = { projectId: project.id, videoId: video.id };
  const link = await createShareLink({ ...params, permission: 'COMMENT' });
  const path = `/api/projects/${project.id}/videos/${video.id}/share`;
  const update = (body: object) =>
    callRoute(PATCH, apiRequest(path, { method: 'PATCH', body }), params);
  const upload = (rawBody: BodyInit, type = 'image/png') =>
    callRoute(
      PATCH,
      apiRequest(path, {
        method: 'PATCH',
        rawBody,
        headers: { 'Content-Type': type },
      }),
      params
    );
  const png = await sharp({
    create: { width: 1600, height: 900, channels: 3, background: '#368877' },
  })
    .png()
    .toBuffer();
  const metadata = () => generateMetadata({ params: Promise.resolve({ token: link.token }) });
  return { owner, video, version, link, upload, update, png: new Uint8Array(png), metadata };
}

function fetchPreview(path: string) {
  const [, , linkId, signature] = new URL(path, 'https://example.test').pathname.split('/');
  return callRoute(GET, apiRequest(path), { linkId, signature });
}

describe('review link thumbnails', () => {
  it('denies writes before decoding the image and preserves the existing thumbnail', async () => {
    const { owner, upload, png, link } = await setup();
    signedInAs(owner);
    expect((await upload(png)).status).toBe(200);
    const saved = await db.shareThumbnail.findUniqueOrThrow({ where: { linkId: link.id } });
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60"/></svg>';
    signedOut();
    expect((await upload(svg)).status).toBe(401);
    expect((await upload(png)).status).toBe(401);
    signedInAs(await createUser());
    expect((await upload(svg)).status).toBe(403);
    expect((await upload(png)).status).toBe(403);
    signedInAs(owner);
    expect((await upload(svg)).status).toBe(400);
    const gif = await sharp(png).resize(16).gif().toBuffer();
    expect((await upload(new Uint8Array(gif), 'image/gif')).status).toBe(400);
    const frames = Buffer.alloc(16 * 32 * 3);
    frames.fill(255, 16 * 16 * 3);
    const animated = await sharp(frames, {
      raw: { width: 16, height: 32, pageHeight: 16, channels: 3 },
    })
      .webp({ delay: [100, 200] })
      .toBuffer();
    expect((await sharp(animated).metadata()).pages).toBe(2);
    expect((await upload(new Uint8Array(animated), 'image/webp')).status).toBe(400);
    expect((await upload(new Uint8Array(5 * 1024 * 1024 + 1))).status).toBe(413);
    expect(await db.shareThumbnail.findUnique({ where: { linkId: link.id } })).toEqual(saved);
  });

  it('keeps the selected cover across settings changes and refuses uploads while locked', async () => {
    const { owner, upload, png, update, link } = await setup();
    signedInAs(owner);
    const original = (await readData(await upload(png))).link;
    const saved = await db.shareThumbnail.findUniqueOrThrow({ where: { linkId: link.id } });
    expect((await readData(await update({ allowDownloads: true }))).link).toMatchObject({
      allowDownloads: true,
      thumbnailPath: original.thumbnailPath,
      hasCustomThumbnail: true,
    });
    const locked = (await readData(await update({ password: 'temporary' }))).link;
    expect(locked.thumbnailPath).toBeNull();
    expect((await upload(png)).status).toBe(400);
    expect((await fetchPreview(original.thumbnailPath)).status).toBe(404);
    const unlocked = (await readData(await update({ clearPassword: true }))).link;
    expect(unlocked.thumbnailPath).not.toBe(original.thumbnailPath);
    expect((await fetchPreview(unlocked.thumbnailPath)).status).toBe(200);
    expect(await db.shareThumbnail.findUnique({ where: { linkId: link.id } })).toEqual(saved);
  });

  it('uses the share origin and only signs the Bunny version’s own thumbnail', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://reviews.example.test');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://marketing.example.test');
    vi.stubEnv('BUNNY_CDN_URL', 'https://preview.b-cdn.net');
    vi.stubEnv('BUNNY_CDN_TOKEN_KEY', 'test-key');
    const { version, metadata } = await setup();
    const fallback = await metadata();
    expect(fallback.openGraph?.images).toEqual(['https://reviews.example.test/meta.webp']);
    await db.videoVersion.update({
      where: { id: version.id },
      data: {
        providerId: 'bunny',
        videoId: 'my-video',
        thumbnailUrl: 'https://preview.b-cdn.net/other/original',
      },
    });
    const card = await metadata();
    expect(card.robots).toEqual({ index: false, follow: false });
    const url = new URL((card.openGraph?.images as string[])[0]);
    expect(url.origin).toBe('https://reviews.example.test');
    const response = await fetchPreview(url.href);
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get('location')!);
    expect(target.origin + target.pathname).toBe(
      'https://preview.b-cdn.net/my-video/thumbnail.jpg'
    );
    expect(target.searchParams.get('token')).toMatch(/.+/);
  });

  it('serves a resized JPEG anonymously and invalidates replaced or revoked images', async () => {
    const { owner, upload, png, link, metadata } = await setup();
    signedInAs(owner);
    const first = (await readData(await upload(png))).link.thumbnailPath;
    const second = (await readData(await upload(png))).link.thumbnailPath;
    signedOut();
    expect((await metadata()).openGraph?.images).toEqual([expect.stringContaining(second)]);
    expect((await fetchPreview(first)).status).toBe(404);
    expect((await fetchPreview(second + 'x')).status).toBe(404);
    const response = await fetchPreview(second);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await sharp(Buffer.from(await response.arrayBuffer())).metadata()).toMatchObject({
      format: 'jpeg',
      width: 1200,
      height: 675,
    });
    await db.shareLink.delete({ where: { id: link.id } });
    expect((await fetchPreview(second)).status).toBe(404);
    expect(await db.shareThumbnail.count()).toBe(0);
  });

  it.each([{ passwordHash: 'locked' }, { expiresAt: new Date(0) }, { token: 'rotated' }])(
    'refuses previously issued images after %o',
    async (data) => {
      const { owner, upload, png, link, metadata, video } = await setup();
      signedInAs(owner);
      const path = (await readData(await upload(png))).link.thumbnailPath;
      expect((await fetchPreview(path)).status).toBe(200);
      await db.shareLink.update({ where: { id: link.id }, data });
      expect((await fetchPreview(path)).status).toBe(404);
      const hidden = await metadata();
      expect(hidden.openGraph).toBeUndefined();
      expect(JSON.stringify(hidden)).not.toContain(video.title);
    }
  );

  it('uses only the active upload and rejects a mismatched legacy watch URL', async () => {
    const { video, link, metadata, version } = await setup();
    await db.videoVersion.update({ where: { id: version.id }, data: { isActive: false } });
    const filename = '9963e479-b15c-40e3-841e-d3392ce386ce.jpg';
    await createVersion({
      videoParentId: video.id,
      versionNumber: 2,
      providerId: 'r2',
      thumbnailUrl: '/api/upload/image/' + filename,
    });
    await createVersion({
      videoParentId: video.id,
      versionNumber: 3,
      providerId: 'r2',
      isActive: false,
      thumbnailUrl: '/api/upload/image/1063e479-b15c-40e3-841e-d3392ce386ce.jpg',
    });
    const card = await metadata();
    const path = (card.openGraph?.images as string[])[0];
    expect((await fetchPreview(path)).status).toBe(200);
    expect(proxy).toHaveBeenCalledWith(expect.objectContaining({ key: 'images/' + filename }));
    const legacy = (videoId: string) =>
      watchMetadata({
        params: Promise.resolve({ videoId }),
        searchParams: Promise.resolve({ shareToken: link.token }),
      });
    expect(await legacy(video.id)).toEqual(card);
    expect(await legacy('another-video')).not.toHaveProperty('openGraph');
  });
});
