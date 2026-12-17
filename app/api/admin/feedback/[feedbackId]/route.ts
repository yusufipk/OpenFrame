import { NextRequest } from 'next/server';
import { auth } from '@/lib/auth';
import { db } from '@/lib/db';
import { apiErrors, successResponse } from '@/lib/api-response';
import { rateLimit } from '@/lib/rate-limit';
import { deleteMediaFilesBestEffort } from '@/lib/r2-cleanup';
import { logError } from '@/lib/logger';

type RouteParams = { params: Promise<{ feedbackId: string }> };

// DELETE /api/admin/feedback/[feedbackId]
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const limited = await rateLimit(request, 'mutate');
    if (limited) return limited;

    const session = await auth();
    if (!session?.user?.isAdmin) {
      return apiErrors.forbidden('Admin access required');
    }

    const { feedbackId } = await params;
    const userFeedbackDelegate = (
      db as unknown as {
        userFeedback?: {
          findUnique: (args: unknown) => Promise<{
            id: string;
            screenshotUrl: string | null;
            screenshots?: Array<{ url: string }>;
          } | null>;
          delete: (args: { where: { id: string } }) => Promise<{ id: string }>;
        };
      }
    ).userFeedback;
    if (!userFeedbackDelegate) {
      return apiErrors.internalError('Feedback model is not available yet');
    }

    let feedbackRecord = await userFeedbackDelegate
      .findUnique({
        where: { id: feedbackId },
        include: {
          screenshots: {
            select: { url: true },
          },
        },
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : '';
        if (message.includes('Unknown field `screenshots`')) return null;
        throw error;
      });

    if (!feedbackRecord) {
      feedbackRecord = await userFeedbackDelegate.findUnique({
        where: { id: feedbackId },
      });
    }

    if (!feedbackRecord) {
      return apiErrors.notFound('Feedback');
    }

    const mediaUrls = new Set<string>();
    if (feedbackRecord.screenshotUrl) mediaUrls.add(feedbackRecord.screenshotUrl);
    (feedbackRecord.screenshots ?? []).forEach((item) => {
      if (item.url) mediaUrls.add(item.url);
    });

    await userFeedbackDelegate.delete({
      where: { id: feedbackId },
    });

    // Screenshots share a prefix with every other image in the bucket. The
    // helper leaves alone anything a comment, an asset, a version or another
    // feedback entry still points at, so an entry that was made to name somebody
    // else's image cannot take that image with it.
    await deleteMediaFilesBestEffort([...mediaUrls]);

    return successResponse({ id: feedbackId });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('Record to delete does not exist')) {
      return apiErrors.notFound('Feedback');
    }
    logError('Error deleting feedback:', error);
    return apiErrors.internalError('Failed to delete feedback');
  }
}
