import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { resolveShare, shareMetadata } from '@/lib/share-preview';
import { getShareSessionFromRequest } from '@/lib/share-session';
import type { Viewport } from 'next';
import { VideoPageContent } from '@/components/video-page-content';
import { ShareLinkBootstrap } from '@/components/share-link-bootstrap';
import { ShareLinkUnlock } from '@/components/share-link-unlock';
import { isS3VideoUploadsEnabled } from '@/lib/feature-flags';
import { REVIEW_PAGE_VIEWPORT } from '@/components/video-page/stacked-layout';

export const viewport: Viewport = REVIEW_PAGE_VIEWPORT;

interface WatchPageProps {
  params: Promise<{ videoId: string }>;
  searchParams: Promise<{ shareToken?: string; unlock?: string }>;
}

function legacyShareToken(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

export async function generateMetadata({ params, searchParams }: WatchPageProps) {
  const token = legacyShareToken((await searchParams).shareToken);
  return token ? shareMetadata(token, (await params).videoId) : {};
}

export default async function WatchPage({ params, searchParams }: WatchPageProps) {
  const { videoId } = await params;
  const { shareToken, unlock } = await searchParams;

  const token = legacyShareToken(shareToken);
  if (token) {
    return <ShareLinkBootstrap videoId={videoId} shareToken={token} />;
  }

  if (unlock === '1') {
    return <ShareLinkUnlock videoId={videoId} />;
  }

  // Restore a previous visitor's own link. Looking up a link by video ID
  // alone would let a revoked reviewer pick up a replacement link.
  const session = getShareSessionFromRequest({ cookies: await cookies() }, videoId);
  if (session && !session.passwordVerified) {
    const share = await resolveShare(session.token);
    if (share?.unlocked && share.videoId === videoId) {
      redirect(`/s/${encodeURIComponent(session.token)}`);
    }
  }

  return (
    <VideoPageContent
      mode="watch"
      videoId={videoId}
      directUploadProvider={isS3VideoUploadsEnabled() ? 'r2' : 'bunny'}
    />
  );
}
