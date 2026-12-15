import { notifyProjectTeam } from '@/lib/notifications';
import { notifyLiveReviewComments } from '@/lib/live-review/notify';
import { recordAccountActivity } from '@/lib/analytics/record';
import { formatTimestamp } from '@/lib/comment-export';
import { logError } from '@/lib/logger';
import type { UploadComment } from '@/lib/upload-comments';

// Announce the batch once, even if the uploader queued a full timeline of notes.
export async function announceUploadComments(
  comments: UploadComment[],
  versionId: string,
  video: { id: string; title: string },
  project: { id: string; name: string; workspace: { ownerId: string } },
  actor: { id: string; name?: string | null }
) {
  const first = comments[0];
  if (!first) return;
  notifyProjectTeam({ projectId: project.id, videoId: video.id }, actor.id, {
    type: 'new_comment',
    projectName: project.name,
    videoTitle: video.title,
    commentAuthor: actor.name || 'Someone',
    commentText:
      comments.length === 1
        ? first.content || 'Drawing'
        : comments.length + ' comments on the new upload',
    timestamp: formatTimestamp(first.timestamp),
    mediaType: 'VIDEO',
    url: (process.env.NEXTAUTH_URL || '') + '/watch/' + video.id,
  }).catch((err) => logError('Upload comment notification failed', err));
  await Promise.all([
    recordAccountActivity({
      name: 'COMMENT_ADDED',
      accountId: project.workspace.ownerId,
      actorId: actor.id,
    }),
    notifyLiveReviewComments(versionId),
  ]);
}
