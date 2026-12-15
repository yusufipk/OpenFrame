import type { Viewport } from 'next';
import { notFound } from 'next/navigation';
import { ShareLinkBootstrap } from '@/components/share-link-bootstrap';
import { resolveShare, shareMetadata } from '@/lib/share-preview';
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

  return <ShareLinkBootstrap videoId={share.videoId} shareToken={token} />;
}
