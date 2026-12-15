import { shareMetadata } from '@/lib/share-preview';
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

export async function generateMetadata({ params, searchParams }: WatchPageProps) {
  const { shareToken } = await searchParams;
  return typeof shareToken === 'string' && shareToken
    ? shareMetadata(shareToken, (await params).videoId)
    : {};
}

export default async function WatchPage({ params, searchParams }: WatchPageProps) {
  const { videoId } = await params;
  const { shareToken, unlock } = await searchParams;

  if (typeof shareToken === 'string' && shareToken.length > 0) {
    return <ShareLinkBootstrap videoId={videoId} shareToken={shareToken} />;
  }

  if (unlock === '1') {
    return <ShareLinkUnlock videoId={videoId} />;
  }

  return (
    <VideoPageContent
      mode="watch"
      videoId={videoId}
      directUploadProvider={isS3VideoUploadsEnabled() ? 'r2' : 'bunny'}
    />
  );
}
