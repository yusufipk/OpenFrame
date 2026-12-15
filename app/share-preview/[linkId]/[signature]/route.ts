import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { apiErrors } from '@/lib/api-response';
import { rateLimit } from '@/lib/rate-limit';
import { proxyR2MediaObject } from '@/lib/r2-media-proxy';
import { previewPath, previewSource, resolveShare } from '@/lib/share-preview';

type Params = { params: Promise<{ linkId: string; signature: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  const limited = await rateLimit(request, 'share-preview', { windowMs: 60000, maxRequests: 120 });
  if (limited) return limited;

  const { linkId, signature } = await params;
  const missing = () => apiErrors.notFound('Thumbnail');
  const row = await db.shareLink.findUnique({ where: { id: linkId }, select: { token: true } });
  if (!row) return missing();
  const share = await resolveShare(row.token);
  if (!share?.unlocked || share.link.id !== linkId) return missing();
  const source = previewSource(share.link);
  if (!source) return missing();
  const expected = Buffer.from(previewPath(share.link, source)!);
  const presented = Buffer.from(`/share-preview/${linkId}/${signature}`);
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented))
    return missing();

  const headers = {
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Robots-Tag': 'noindex',
    'Referrer-Policy': 'no-referrer',
  };
  if (source.kind === 'remote') return NextResponse.redirect(source.url, { status: 302, headers });
  if (source.kind === 'storage') {
    return proxyR2MediaObject({
      request,
      key: source.key,
      fallbackContentType: 'image/jpeg',
      cacheControl: headers['Cache-Control'],
      extraHeaders: headers,
      internalErrorMessage: 'Failed to load thumbnail',
    });
  }

  const image = await db.shareThumbnail.findUnique({
    where: { linkId, revision: source.revision },
    select: { jpeg: true },
  });
  if (!image) return missing();
  return new NextResponse(image.jpeg, { headers: { ...headers, 'Content-Type': 'image/jpeg' } });
}
