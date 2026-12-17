import type { Viewport } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { ShareLinkBootstrap } from '@/components/share-link-bootstrap';
import { VideoPageContent } from '@/components/video-page-content';
import { isS3VideoUploadsEnabled } from '@/lib/feature-flags';
import { resolveShare, shareMetadata } from '@/lib/share-preview';
import { getShareSessionFromRequest } from '@/lib/share-session';
import { REVIEW_PAGE_VIEWPORT } from '@/components/video-page/stacked-layout';

export const viewport: Viewport = REVIEW_PAGE_VIEWPORT;

interface ShortSharePageProps {
  params: Promise<{ token: string }>;
}

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: ShortSharePageProps) {
  return shareMetadata((await params).token);
}

export default async function ShortSharePage({ params }: ShortSharePageProps) {
  const { token } = await params;
  const share = await resolveShare(token);
  if (!share) notFound();

  const { videoId } = share;
  const player = (
    <VideoPageContent
      mode="watch"
      videoId={videoId}
      directUploadProvider={isS3VideoUploadsEnabled() ? 'r2' : 'bunny'}
    />
  );
  // Reloading the same review should not spend another unlock attempt.
  const session = getShareSessionFromRequest({ cookies: await cookies() }, videoId);
  if (share.unlocked && session?.token === token) return player;

  return (
    <ShareLinkBootstrap key={token} videoId={videoId} shareToken={token}>
      {player}
    </ShareLinkBootstrap>
  );
}
