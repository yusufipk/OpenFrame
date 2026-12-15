import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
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

async function setup() {
  const { owner, project, video, version } = await seedVersion({ visibility: 'PRIVATE' });
  const params = { projectId: project.id, videoId: video.id };
  const link = await createShareLink({ ...params, permission: 'COMMENT' });
  const path = `/api/projects/${project.id}/videos/${video.id}/share`;
  const upload = (rawBody: BodyInit) =>
    callRoute(
      PATCH,
      apiRequest(path, {
        method: 'PATCH',
        rawBody,
        headers: { 'Content-Type': 'image/png' },
      }),
      params
    );
  const png = await sharp({
    create: { width: 1600, height: 900, channels: 3, background: '#368877' },
  })
    .png()
    .toBuffer();
  const metadata = () => generateMetadata({ params: Promise.resolve({ token: link.token }) });
  return { owner, video, version, link, upload, png: new Uint8Array(png), metadata };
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
    signedOut();
    expect((await upload(png)).status).toBe(401);
    signedInAs(await createUser());
    expect((await upload(png)).status).toBe(403);
    signedInAs(owner);
    expect((await upload('<svg/>')).status).toBe(400);
    expect((await upload(new Uint8Array(5 * 1024 * 1024 + 1))).status).toBe(413);
    expect(await db.shareThumbnail.findUnique({ where: { linkId: link.id } })).toEqual(saved);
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
    const { video, link, metadata } = await setup();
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
