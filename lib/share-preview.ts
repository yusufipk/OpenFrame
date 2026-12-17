import { createHmac } from 'node:crypto';
import type { Metadata } from 'next';
import type { Prisma } from '@prisma/client';
import { cache } from 'react';
import { signBunnyVideoFileUrl } from '@/lib/bunny-cdn-token';
import { db } from '@/lib/db';
import { SAFE_IMAGE_PROXY_PATH } from '@/lib/image-upload-validation';
import { headers } from 'next/headers';
import { configuredPublicOrigin } from '@/lib/request-origin';
import { seoConfig } from '@/lib/seo';
import { validateShareLinkAccess } from '@/lib/share-links';
import { youtubeProvider } from '@/lib/video-providers/youtube';

export const previewSelect = {
  id: true,
  token: true,
  videoId: true,
  projectId: true,
  passwordHash: true,
  expiresAt: true,
  thumbnail: { select: { revision: true } },
  video: {
    select: {
      title: true,
      projectId: true,
      versions: {
        orderBy: [{ isActive: 'desc' }, { versionNumber: 'desc' }],
        take: 1,
        select: { id: true, providerId: true, videoId: true, thumbnailUrl: true },
      },
    },
  },
} satisfies Prisma.ShareLinkSelect;

type PreviewLink = Prisma.ShareLinkGetPayload<{ select: typeof previewSelect }>;

export function previewSource(link: PreviewLink) {
  if (
    !link.video ||
    link.video.projectId !== link.projectId ||
    link.passwordHash ||
    (link.expiresAt && link.expiresAt.getTime() <= Date.now())
  )
    return null;
  if (link.thumbnail) return { kind: 'custom', revision: link.thumbnail.revision } as const;

  const version = link.video.versions[0];
  if (!version) return null;
  const { providerId, videoId, thumbnailUrl, id: revision } = version;
  if (providerId === 'youtube' && /^[\w-]{11}$/.test(videoId)) {
    return {
      kind: 'remote',
      revision,
      url: youtubeProvider.getThumbnailUrl(videoId, 'large'),
    } as const;
  }
  if (providerId === 'bunny') {
    const url = signBunnyVideoFileUrl(videoId, 'thumbnail.jpg');
    return url ? ({ kind: 'remote', revision, url } as const) : null;
  }
  // Only these providers bind the thumbnail to the upload on the server.
  if (
    (providerId === 'r2' || providerId === 'r2-image') &&
    thumbnailUrl &&
    SAFE_IMAGE_PROXY_PATH.test(thumbnailUrl) &&
    /\.(jpe?g|png|webp)$/i.test(thumbnailUrl)
  ) {
    return {
      kind: 'storage',
      revision,
      key: 'images/' + thumbnailUrl.slice('/api/upload/image/'.length),
    } as const;
  }
  return null;
}

// Give unfurlers an image-only URL. Rotating the link or changing the thumbnail
// invalidates it without putting a review credential in the image request.
export function previewPath(link: PreviewLink, source = previewSource(link)) {
  if (!source) return null;
  const signature = createHmac('sha256', link.token)
    .update(JSON.stringify([link.id, link.videoId, source.kind, source.revision]))
    .digest('base64url');
  return `/share-preview/${link.id}/${signature}`;
}

export const resolveShare = cache(async (token: string) => {
  const link = await db.shareLink.findUnique({ where: { token }, select: previewSelect });
  if (!link?.videoId || !link.video || link.video.projectId !== link.projectId) return null;
  const access = await validateShareLinkAccess({
    token,
    projectId: link.projectId,
    videoId: link.videoId,
    requiredPermission: 'VIEW',
  });
  if (!access.hasAccess && !access.requiresPassword) return null;
  return { link, videoId: link.videoId, title: link.video.title, unlocked: access.hasAccess };
});

export async function shareMetadata(token: string, videoId?: string): Promise<Metadata> {
  const base: Metadata = {
    robots: { index: false, follow: false },
    alternates: { canonical: null },
    referrer: 'strict-origin',
  };
  const share = await resolveShare(token);
  if (!share?.unlocked || (videoId !== undefined && share.videoId !== videoId)) return base;

  const { title, link } = share;
  const origin = configuredPublicOrigin() ?? (await headers()).get('x-openframe-share-origin');
  if (!origin) return base;
  const images = [new URL(previewPath(link) ?? seoConfig.ogImage, origin).href];
  const description = 'Open this review on OpenFrame.';
  return {
    ...base,
    title,
    description,
    openGraph: { type: 'website', siteName: seoConfig.name, title, description, images },
    twitter: { card: 'summary_large_image', title, description, images },
  };
}
