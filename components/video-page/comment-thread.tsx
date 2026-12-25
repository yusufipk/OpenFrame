'use client';

import { memo } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Circle,
  Clock,
  Download,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  Mic,
  MoreVertical,
  Pause,
  Pencil,
  Play,
  Reply,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { CommentRichText } from '@/components/video-page/comment-rich-text';
import type { CommentsPaneProps } from '@/components/video-page/comments-pane';
import {
  CommentImageGallery,
  ImageAttachmentStrip,
} from '@/components/video-page/image-attachments';
import { MentionTextarea } from '@/components/video-page/mention-textarea';
import type { Comment } from '@/components/video-page/types';
import { MAX_COMMENT_IMAGES } from '@/lib/comment-images';
import { cn } from '@/lib/utils';

type AttachmentHandlers = Pick<
  CommentsPaneProps,
  'handlePaste' | 'handleImageSelect' | 'removeImageFile'
>;

export type CommentEditor = AttachmentHandlers &
  Pick<
    CommentsPaneProps,
    | 'editText'
    | 'setEditText'
    | 'editTagId'
    | 'setEditTagId'
    | 'availableTags'
    | 'editImageUrls'
    | 'editImageFiles'
    | 'removeEditImageUrl'
    | 'onStartEditAnnotation'
    | 'isSubmittingEdit'
    | 'handleEditComment'
    | 'cancelEditingComment'
  > & {
    /** The comment or reply being edited. */
    commentId: string;
  };

export type ReplyEditor = AttachmentHandlers &
  Pick<
    CommentsPaneProps,
    | 'replyText'
    | 'replyRangeStart'
    | 'toggleReplyRangeSelection'
    | 'handleReplyComment'
    | 'startReplyRecording'
    | 'isReplyRecording'
    | 'replyRecordingTime'
    | 'stopReplyRecording'
    | 'cancelReplyRecording'
    | 'replyAudioBlob'
    | 'replyImageFiles'
    | 'submitReplyWithMedia'
    | 'isSubmittingReply'
    | 'isUploadingReplyAudio'
    | 'isUploadingReplyImage'
  > & {
    replyRangeButtonLabel: string;
    replyRangeLabel: string | null;
  };

export type VoicePlayback = Pick<
  CommentsPaneProps,
  'playingVoiceId' | 'voiceProgress' | 'voiceCurrentTime' | 'voicePlaybackRate' | 'toggleVoiceSpeed'
>;

interface CommentThreadProps extends Pick<
  CommentsPaneProps,
  | 'canResolveComments'
  | 'handleResolveComment'
  | 'handleSeekToTimestamp'
  | 'currentUserId'
  | 'projectOwnerId'
  | 'startEditingComment'
  | 'startEditingReply'
  | 'handleDeleteComment'
  | 'playVoice'
  | 'downloadVoice'
  | 'downloadingVoiceIds'
  | 'canDownloadVoiceNotes'
  | 'formatTime'
  | 'onOpenCommentImage'
  | 'onOpenCommentAudio'
  | 'attachmentCommentCounts'
  | 'setReplyingTo'
  | 'setReplyText'
  | 'clearReplyRangeSelection'
  | 'assets'
  | 'onAssetMentionClick'
  | 'editImageInputRef'
  | 'replyImageInputRef'
> {
  comment: Comment;
  uploading: boolean;
  isImage: boolean;
  /** Set while this comment or one of its replies is being edited. */
  edit: CommentEditor | null;
  /** Set while a reply to this comment is being written. */
  replyEditor: ReplyEditor | null;
  /** Set while a voice note of this thread, or of the reply being written, plays. */
  voice: VoicePlayback | null;
}

/**
 * Names the download after the reviewer and the frame they were talking about,
 * so a folder of voice notes still makes sense next to the cut.
 */
function voiceNoteFileName(
  entry: { timestamp: number; author: { name: string | null } | null; guestName: string | null },
  formatTime: (seconds: number) => string
): string {
  const who = entry.author?.name || entry.guestName || 'guest';
  return `voice-${who}-${formatTime(entry.timestamp).replace(/:/g, '-')}`;
}

/**
 * One comment with its replies and, while they are open, its editors.
 *
 * The page renders several times a second during playback and on every key typed into a
 * composer. The state that moves (a draft, a recording, voice progress) is handed only to
 * the thread it belongs to, so that memo lets every other thread skip those renders.
 */
export const CommentThread = memo(function CommentThread({
  comment,
  uploading,
  isImage,
  edit,
  replyEditor,
  voice,
  canResolveComments,
  handleResolveComment,
  handleSeekToTimestamp,
  currentUserId,
  projectOwnerId,
  startEditingComment,
  startEditingReply,
  handleDeleteComment,
  playVoice,
  downloadVoice,
  downloadingVoiceIds,
  canDownloadVoiceNotes,
  formatTime,
  onOpenCommentImage,
  onOpenCommentAudio,
  attachmentCommentCounts,
  setReplyingTo,
  setReplyText,
  clearReplyRangeSelection,
  assets,
  onAssetMentionClick,
  editImageInputRef,
  replyImageInputRef,
}: CommentThreadProps) {
  const formatCommentRange = (timestamp: number, timestampEnd: number | null) => {
    if (timestampEnd === null) return formatTime(timestamp);
    return `${formatTime(timestamp)} - ${formatTime(timestampEnd)}`;
  };
  const replyAudioBlob = replyEditor?.replyAudioBlob ?? null;
  const authorName = comment.author?.name || comment.guestName || 'Anonymous';
  const canEditComment = comment.canEdit ?? comment.author?.id === currentUserId;
  const canDeleteComment =
    comment.canDelete ?? (comment.author?.id === currentUserId || projectOwnerId === currentUserId);
  const canManageComment = canEditComment || canDeleteComment;

  return (
    <div
      className={cn(
        'group rounded-lg border p-3 transition-colors hover:bg-accent/50',
        comment.isResolved && 'opacity-60'
      )}
    >
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 min-w-0">
          <Avatar className="h-6 w-6 shrink-0">
            <AvatarImage src={comment.author?.image ?? undefined} />
            <AvatarFallback className="text-xs">{authorName.charAt(0)}</AvatarFallback>
          </Avatar>
          <span className="text-sm font-medium truncate">{authorName}</span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {!isImage && (
            <button
              onClick={() =>
                handleSeekToTimestamp(comment.timestamp, comment.annotationData, {
                  commentId: comment.id,
                  pauseAfterSeek: true,
                  timestampEnd: comment.timestampEnd,
                })
              }
              className="flex items-center gap-1 text-xs text-primary hover:underline px-1.5 py-0.5 rounded bg-primary/10 hover:bg-primary/20 transition-colors"
              title="Jump to this timestamp"
            >
              <Clock className="h-3 w-3" />
              {formatCommentRange(comment.timestamp, comment.timestampEnd)}
              <ArrowUpRight className="h-3 w-3" />
            </button>
          )}
          {isImage && comment.annotationData && (
            <button
              onClick={() => handleSeekToTimestamp(0, comment.annotationData)}
              className="rounded bg-violet-500/15 px-2 py-1 text-xs text-violet-400 hover:bg-violet-500/25"
            >
              View annotation
            </button>
          )}
          {canResolveComments && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={() => handleResolveComment(comment.id, comment.isResolved)}
            >
              {comment.isResolved ? (
                <CheckCircle2 className="h-4 w-4 text-green-500" />
              ) : (
                <Circle className="h-4 w-4" />
              )}
            </Button>
          )}
          {canManageComment && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Comment actions"
                  className="h-6 w-6"
                >
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onClick={() => {
                    clearReplyRangeSelection();
                    setReplyingTo(comment.id);
                    setReplyText('');
                  }}
                >
                  <Reply className="h-4 w-4 mr-2" />
                  Reply
                </DropdownMenuItem>
                {canEditComment && (
                  <DropdownMenuItem onClick={() => startEditingComment(comment)}>
                    <Pencil className="h-4 w-4 mr-2" />
                    Edit
                  </DropdownMenuItem>
                )}
                {canDeleteComment && (
                  <DropdownMenuItem
                    className="text-destructive"
                    onClick={() => handleDeleteComment(comment.id)}
                  >
                    <Trash2 className="h-4 w-4 mr-2" />
                    Delete
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {edit?.commentId === comment.id ? (
        <div className="mb-2">
          <MentionTextarea
            value={edit.editText}
            onChange={edit.setEditText}
            assets={assets}
            rows={2}
            className="resize-none text-sm mb-1"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                edit.handleEditComment(comment.id);
              }
              if (e.key === 'Escape') {
                edit.cancelEditingComment();
              }
            }}
            onPaste={(e) => edit.handlePaste(e, 'edit')}
          />
          <ImageAttachmentStrip
            existingUrls={edit.editImageUrls}
            onRemoveExisting={edit.removeEditImageUrl}
            files={edit.editImageFiles}
            onRemoveFile={(index) => edit.removeImageFile(index, 'edit')}
            compact
          />
          <div className="flex items-center gap-1 flex-wrap">
            <Button
              size="sm"
              onClick={() => edit.handleEditComment(comment.id)}
              disabled={
                (!edit.editText.trim() &&
                  edit.editImageUrls.length === 0 &&
                  edit.editImageFiles.length === 0) ||
                edit.isSubmittingEdit
              }
              className="h-7 text-xs"
            >
              {edit.isSubmittingEdit ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Save'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={edit.cancelEditingComment}
              className="h-7 text-xs"
            >
              Cancel
            </Button>
            <Button
              size="icon"
              variant="outline"
              className="h-7 w-7"
              onClick={() => editImageInputRef.current?.click()}
              disabled={
                edit.editImageUrls.length + edit.editImageFiles.length >= MAX_COMMENT_IMAGES
              }
              title={`Attach images (up to ${MAX_COMMENT_IMAGES})`}
            >
              <ImageIcon className="h-3.5 w-3.5" />
            </Button>
            <input
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              ref={editImageInputRef}
              onChange={(e) => edit.handleImageSelect(e, 'edit')}
            />
            <Button
              size="icon"
              variant={comment.annotationData ? 'default' : 'outline'}
              className={`h-7 w-7 ${comment.annotationData ? 'bg-violet-500 hover:bg-violet-600' : ''}`}
              onClick={() => {
                edit.onStartEditAnnotation();
              }}
              title={comment.annotationData ? 'Redraw annotation' : 'Add annotation'}
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            {edit.availableTags.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant={edit.editTagId ? 'default' : 'outline'}
                    className="h-7 text-xs ml-auto"
                    style={
                      edit.editTagId
                        ? {
                            backgroundColor: edit.availableTags.find((t) => t.id === edit.editTagId)
                              ?.color,
                          }
                        : undefined
                    }
                  >
                    <Tag className="h-3 w-3 mr-1" />
                    {edit.editTagId
                      ? edit.availableTags.find((t) => t.id === edit.editTagId)?.name || 'Tag'
                      : 'Tag'}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => edit.setEditTagId(null)} className="gap-2">
                    <X className="h-3 w-3" />
                    No Tag
                    {!edit.editTagId && <span className="ml-auto">✓</span>}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  {edit.availableTags.map((tag) => (
                    <DropdownMenuItem
                      key={tag.id}
                      onClick={() => edit.setEditTagId(tag.id)}
                      className="gap-2"
                    >
                      <span
                        className="w-3 h-3 rounded-full shrink-0"
                        style={{ backgroundColor: tag.color }}
                      />
                      {tag.name}
                      {edit.editTagId === tag.id && <span className="ml-auto">✓</span>}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      ) : (
        <div className="mb-2">
          {comment.content && (
            <p className="text-sm mb-2 whitespace-pre-wrap break-words">
              {uploading ? (
                comment.content
              ) : (
                <CommentRichText
                  text={comment.content}
                  onAssetMentionClick={onAssetMentionClick}
                  assets={assets}
                />
              )}
            </p>
          )}
          <CommentImageGallery
            images={comment.images}
            commentId={comment.id}
            attachmentCommentCounts={attachmentCommentCounts}
            onOpen={(image) => onOpenCommentImage(comment.id, image)}
            className="mb-2"
          />
        </div>
      )}

      {comment.voiceUrl && (
        <div className="flex flex-wrap items-center gap-2 rounded bg-muted p-2 mb-2">
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 shrink-0"
            onClick={() => playVoice(comment.id, comment.voiceUrl!, comment.voiceDuration || 0)}
          >
            {voice?.playingVoiceId === comment.id ? (
              <Pause className="h-4 w-4" />
            ) : (
              <Play className="h-4 w-4" />
            )}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="order-1 shrink-0"
            aria-label="Open voice preview"
            onClick={() => onOpenCommentAudio(comment.id, comment.voiceUrl!)}
          >
            Open preview
          </Button>
          {(attachmentCommentCounts[`comment-audio:${comment.id}`] || 0) > 0 && (
            <Button
              size="sm"
              variant="secondary"
              className="order-1 h-7 shrink-0 px-2 text-xs"
              aria-label={`${attachmentCommentCounts[`comment-audio:${comment.id}`]} comments on voice note`}
              onClick={() => onOpenCommentAudio(comment.id, comment.voiceUrl!)}
            >
              <MessageSquare className="mr-1 h-3 w-3" />
              {attachmentCommentCounts[`comment-audio:${comment.id}`]}
            </Button>
          )}
          <div className="h-2 min-w-[70px] flex-1 overflow-hidden rounded-full bg-primary/20">
            <div
              className="h-full bg-primary rounded-full"
              style={{
                width: voice?.playingVoiceId === comment.id ? `${voice.voiceProgress}%` : '0%',
              }}
            />
          </div>
          <span className="text-xs text-muted-foreground tabular-nums shrink-0">
            {voice?.playingVoiceId === comment.id
              ? `${formatTime(voice.voiceCurrentTime)} / ${formatTime(comment.voiceDuration || 0)}`
              : formatTime(comment.voiceDuration || 0)}
          </span>
          {voice?.playingVoiceId === comment.id && (
            <button
              onClick={voice.toggleVoiceSpeed}
              className="text-[10px] font-bold px-1 py-0.5 rounded bg-muted hover:bg-muted-foreground/20 tabular-nums shrink-0"
            >
              {voice.voicePlaybackRate}x
            </button>
          )}
          {canDownloadVoiceNotes && (
            <Button
              size="icon"
              variant="ghost"
              className="h-8 w-8 shrink-0"
              title="Download as WAV"
              aria-label="Download voice note as WAV"
              disabled={downloadingVoiceIds.has(comment.id)}
              onClick={() =>
                downloadVoice(comment.id, comment.voiceUrl!, voiceNoteFileName(comment, formatTime))
              }
            >
              {downloadingVoiceIds.has(comment.id) ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
            </Button>
          )}
        </div>
      )}

      <div className="flex items-center justify-between">
        <p className="text-xs text-muted-foreground">
          {uploading ? 'Pending upload' : new Date(comment.createdAt).toLocaleDateString()}
        </p>
        {comment.annotationData && (
          <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-violet-500 text-white shrink-0 flex items-center gap-1">
            <Pencil className="h-2.5 w-2.5" />
            Annotated
          </span>
        )}
        {comment.tag && (
          <span
            className="text-[10px] font-medium px-2 py-0.5 rounded-full text-white shrink-0"
            style={{ backgroundColor: comment.tag.color }}
          >
            {comment.tag.name}
          </span>
        )}
      </div>

      {comment.replies && comment.replies.length > 0 && (
        <div className="mt-3 pl-3 border-l-2 space-y-2">
          {comment.replies.map((reply) => {
            const replyAuthor = reply.author?.name || reply.guestName || 'Anonymous';
            const canEditReply = reply.canEdit ?? reply.author?.id === currentUserId;
            const canDeleteReply =
              reply.canDelete ??
              (reply.author?.id === currentUserId || projectOwnerId === currentUserId);
            const canManageReply = canEditReply || canDeleteReply;
            return (
              <div key={reply.id} className="group/reply text-sm">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="flex items-center gap-2">
                    <Avatar className="h-5 w-5">
                      <AvatarFallback className="text-xs">{replyAuthor.charAt(0)}</AvatarFallback>
                    </Avatar>
                    <span className="font-medium text-xs">{replyAuthor}</span>
                    {!isImage && (
                      <button
                        onClick={() =>
                          handleSeekToTimestamp(reply.timestamp, reply.annotationData, {
                            commentId: reply.id,
                            pauseAfterSeek: true,
                            timestampEnd: reply.timestampEnd,
                          })
                        }
                        className="flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary transition-colors hover:bg-primary/20"
                        title="Jump to this reply"
                      >
                        <Clock className="h-2.5 w-2.5" />
                        {formatCommentRange(reply.timestamp, reply.timestampEnd)}
                      </button>
                    )}
                    <span className="text-xs text-muted-foreground">
                      {new Date(reply.createdAt).toLocaleDateString()}
                    </span>
                  </div>
                  {canManageReply && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0">
                          <MoreVertical className="h-3 w-3" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {canEditReply && (
                          <DropdownMenuItem onClick={() => startEditingReply(reply)}>
                            <Pencil className="h-4 w-4 mr-2" />
                            Edit
                          </DropdownMenuItem>
                        )}
                        {canDeleteReply && (
                          <DropdownMenuItem
                            className="text-destructive"
                            onClick={() => handleDeleteComment(reply.id)}
                          >
                            <Trash2 className="h-4 w-4 mr-2" />
                            Delete
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
                {edit?.commentId === reply.id ? (
                  <div className="mb-1">
                    <MentionTextarea
                      value={edit.editText}
                      onChange={edit.setEditText}
                      assets={assets}
                      rows={2}
                      className="resize-none text-sm mb-1"
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          edit.handleEditComment(reply.id);
                        }
                        if (e.key === 'Escape') {
                          edit.cancelEditingComment();
                        }
                      }}
                      onPaste={(e) => edit.handlePaste(e, 'edit')}
                    />
                    <ImageAttachmentStrip
                      existingUrls={edit.editImageUrls}
                      onRemoveExisting={edit.removeEditImageUrl}
                      files={edit.editImageFiles}
                      onRemoveFile={(index) => edit.removeImageFile(index, 'edit')}
                      compact
                    />
                    <div className="flex gap-1">
                      <Button
                        size="sm"
                        onClick={() => edit.handleEditComment(reply.id)}
                        disabled={
                          (!edit.editText.trim() &&
                            edit.editImageUrls.length === 0 &&
                            edit.editImageFiles.length === 0) ||
                          edit.isSubmittingEdit
                        }
                        className="h-7 text-xs"
                      >
                        {edit.isSubmittingEdit ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          'Save'
                        )}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={edit.cancelEditingComment}
                        className="h-7 text-xs"
                      >
                        Cancel
                      </Button>
                      <Button
                        size="icon"
                        variant="outline"
                        className="h-7 w-7"
                        onClick={() => editImageInputRef.current?.click()}
                        disabled={
                          edit.editImageUrls.length + edit.editImageFiles.length >=
                          MAX_COMMENT_IMAGES
                        }
                        title={`Attach images (up to ${MAX_COMMENT_IMAGES})`}
                      >
                        <ImageIcon className="h-3.5 w-3.5" />
                      </Button>
                      <input
                        type="file"
                        accept="image/*"
                        multiple
                        className="hidden"
                        ref={editImageInputRef}
                        onChange={(e) => edit.handleImageSelect(e, 'edit')}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="mb-1">
                    {reply.content && (
                      <p className="text-sm whitespace-pre-wrap break-words">
                        <CommentRichText
                          text={reply.content}
                          onAssetMentionClick={onAssetMentionClick}
                          assets={assets}
                        />
                      </p>
                    )}
                    <CommentImageGallery
                      images={reply.images}
                      commentId={reply.id}
                      attachmentCommentCounts={attachmentCommentCounts}
                      onOpen={(image) => onOpenCommentImage(reply.id, image)}
                      compact
                      className="mt-2"
                    />
                  </div>
                )}
                {reply.voiceUrl && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 rounded bg-muted p-1.5">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-6 w-6 shrink-0"
                      onClick={() => playVoice(reply.id, reply.voiceUrl!, reply.voiceDuration || 0)}
                    >
                      {voice?.playingVoiceId === reply.id ? (
                        <Pause className="h-3 w-3" />
                      ) : (
                        <Play className="h-3 w-3" />
                      )}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="order-1 h-7 shrink-0 px-2 text-xs"
                      aria-label="Open voice preview"
                      onClick={() => onOpenCommentAudio(reply.id, reply.voiceUrl!)}
                    >
                      Open preview
                    </Button>
                    {(attachmentCommentCounts[`comment-audio:${reply.id}`] || 0) > 0 && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="order-1 h-7 shrink-0 px-2 text-xs"
                        aria-label={`${attachmentCommentCounts[`comment-audio:${reply.id}`]} comments on voice note`}
                        onClick={() => onOpenCommentAudio(reply.id, reply.voiceUrl!)}
                      >
                        <MessageSquare className="mr-1 h-3 w-3" />
                        {attachmentCommentCounts[`comment-audio:${reply.id}`]}
                      </Button>
                    )}
                    <div className="h-1.5 min-w-[70px] flex-1 overflow-hidden rounded-full bg-primary/20">
                      <div
                        className="h-full bg-primary rounded-full"
                        style={{
                          width:
                            voice?.playingVoiceId === reply.id ? `${voice.voiceProgress}%` : '0%',
                        }}
                      />
                    </div>
                    <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                      {voice?.playingVoiceId === reply.id
                        ? `${formatTime(voice.voiceCurrentTime)} / ${formatTime(reply.voiceDuration || 0)}`
                        : formatTime(reply.voiceDuration || 0)}
                    </span>
                    {voice?.playingVoiceId === reply.id && (
                      <button
                        onClick={voice.toggleVoiceSpeed}
                        className="text-[10px] font-bold px-1 py-0.5 rounded bg-muted hover:bg-muted-foreground/20 tabular-nums shrink-0"
                      >
                        {voice.voicePlaybackRate}x
                      </button>
                    )}
                    {canDownloadVoiceNotes && (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-6 w-6 shrink-0"
                        title="Download as WAV"
                        aria-label="Download voice note as WAV"
                        disabled={downloadingVoiceIds.has(reply.id)}
                        onClick={() =>
                          downloadVoice(
                            reply.id,
                            reply.voiceUrl!,
                            voiceNoteFileName(reply, formatTime)
                          )
                        }
                      >
                        {downloadingVoiceIds.has(reply.id) ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Download className="h-3 w-3" />
                        )}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {replyEditor && (
        <div className="mt-3 pl-3 border-l-2">
          {replyEditor.isReplyRecording ? (
            <div className="flex items-center gap-2 p-2 bg-destructive/10 border border-destructive/30 rounded-lg mb-1">
              <div className="h-2 w-2 rounded-full bg-destructive animate-pulse" />
              <span className="text-xs font-medium text-destructive">
                {formatTime(replyEditor.replyRecordingTime)}
              </span>
              <div className="flex-1" />
              <Button
                size="sm"
                variant="destructive"
                onClick={replyEditor.stopReplyRecording}
                className="h-6 text-xs"
              >
                Stop
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={replyEditor.cancelReplyRecording}
                className="h-6 text-xs"
              >
                <X className="h-3 w-3" />
              </Button>
            </div>
          ) : replyAudioBlob ? (
            <div className="space-y-1 mb-1">
              <div className="flex items-center gap-2 p-2 bg-muted rounded-lg">
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-6 w-6"
                  onClick={() => {
                    const url = URL.createObjectURL(replyAudioBlob);
                    playVoice('reply-preview', url, replyEditor.replyRecordingTime);
                  }}
                >
                  {voice?.playingVoiceId === 'reply-preview' ? (
                    <Pause className="h-3 w-3" />
                  ) : (
                    <Play className="h-3 w-3" />
                  )}
                </Button>
                <div className="flex-1 h-1.5 bg-primary/20 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-primary rounded-full"
                    style={{
                      width:
                        voice?.playingVoiceId === 'reply-preview'
                          ? `${voice.voiceProgress}%`
                          : '0%',
                    }}
                  />
                </div>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {voice?.playingVoiceId === 'reply-preview'
                    ? `${formatTime(voice.voiceCurrentTime)} / ${formatTime(replyEditor.replyRecordingTime)}`
                    : formatTime(replyEditor.replyRecordingTime)}
                </span>
                {voice?.playingVoiceId === 'reply-preview' && (
                  <button
                    onClick={voice.toggleVoiceSpeed}
                    className="text-[10px] font-bold px-1 py-0.5 rounded bg-muted hover:bg-muted-foreground/20 tabular-nums shrink-0"
                  >
                    {voice.voicePlaybackRate}x
                  </button>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-6 w-6"
                  onClick={replyEditor.cancelReplyRecording}
                >
                  <X className="h-3 w-3" />
                </Button>
              </div>

              <ImageAttachmentStrip
                files={replyEditor.replyImageFiles}
                onRemoveFile={(index) => replyEditor.removeImageFile(index, 'reply')}
                compact
              />

              <MentionTextarea
                value={replyEditor.replyText}
                onChange={setReplyText}
                assets={assets}
                placeholder="Add a note (optional)..."
                rows={1}
                className="resize-none text-sm"
              />
              {!isImage && (
                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    size="sm"
                    variant={replyEditor.replyRangeStart !== null ? 'default' : 'outline'}
                    className="h-7 text-xs"
                    onClick={replyEditor.toggleReplyRangeSelection}
                  >
                    {replyEditor.replyRangeButtonLabel}
                  </Button>
                  {replyEditor.replyRangeLabel && (
                    <span className="rounded-md border px-2 py-1 text-xs text-muted-foreground tabular-nums">
                      {replyEditor.replyRangeLabel}
                    </span>
                  )}
                  {replyEditor.replyRangeStart !== null && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={clearReplyRangeSelection}
                    >
                      Clear
                    </Button>
                  )}
                </div>
              )}
              <div className="flex gap-1 mt-2">
                <Button
                  size="sm"
                  onClick={() => replyEditor.submitReplyWithMedia(comment.id)}
                  disabled={replyEditor.isUploadingReplyAudio || replyEditor.isUploadingReplyImage}
                  className="h-7 text-xs"
                >
                  {replyEditor.isUploadingReplyAudio || replyEditor.isUploadingReplyImage ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    'Send Reply'
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={replyEditor.cancelReplyRecording}
                  className="h-7 text-xs"
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <>
              <ImageAttachmentStrip
                files={replyEditor.replyImageFiles}
                onRemoveFile={(index) => replyEditor.removeImageFile(index, 'reply')}
                compact
              />
              <div className="flex gap-1">
                <MentionTextarea
                  value={replyEditor.replyText}
                  onChange={setReplyText}
                  assets={assets}
                  placeholder="Write a reply..."
                  rows={2}
                  className="resize-none text-sm flex-1"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      replyEditor.handleReplyComment(comment.id);
                    }
                    if (e.key === 'Escape') {
                      clearReplyRangeSelection();
                      setReplyingTo(null);
                      setReplyText('');
                    }
                  }}
                  onPaste={(e) => replyEditor.handlePaste(e, 'reply')}
                />
                <Button
                  size="icon"
                  variant="outline"
                  onClick={replyEditor.startReplyRecording}
                  title="Record voice reply"
                  className="h-8 w-8 shrink-0 self-end"
                >
                  <Mic className="h-3 w-3" />
                </Button>
                <Button
                  size="icon"
                  variant="outline"
                  onClick={() => replyImageInputRef.current?.click()}
                  disabled={replyEditor.replyImageFiles.length >= MAX_COMMENT_IMAGES}
                  title={`Attach images (up to ${MAX_COMMENT_IMAGES})`}
                  className="h-8 w-8 shrink-0 self-end"
                >
                  <ImageIcon className="h-3 w-3" />
                </Button>
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  ref={replyImageInputRef}
                  onChange={(e) => replyEditor.handleImageSelect(e, 'reply')}
                />
              </div>
              {!isImage && (
                <div className="mt-2 flex items-center gap-2 flex-wrap">
                  <Button
                    size="sm"
                    variant={replyEditor.replyRangeStart !== null ? 'default' : 'outline'}
                    className="h-7 text-xs"
                    onClick={replyEditor.toggleReplyRangeSelection}
                  >
                    {replyEditor.replyRangeButtonLabel}
                  </Button>
                  {replyEditor.replyRangeLabel && (
                    <span className="rounded-md border px-2 py-1 text-xs text-muted-foreground tabular-nums">
                      {replyEditor.replyRangeLabel}
                    </span>
                  )}
                  {replyEditor.replyRangeStart !== null && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={clearReplyRangeSelection}
                    >
                      Clear
                    </Button>
                  )}
                </div>
              )}
              <div className="flex gap-1 mt-1">
                <Button
                  size="sm"
                  onClick={() => replyEditor.handleReplyComment(comment.id)}
                  disabled={
                    (!replyEditor.replyText.trim() && replyEditor.replyImageFiles.length === 0) ||
                    replyEditor.isSubmittingReply ||
                    replyEditor.isUploadingReplyImage
                  }
                  className="h-7 text-xs"
                >
                  {replyEditor.isSubmittingReply || replyEditor.isUploadingReplyImage ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    'Reply'
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    clearReplyRangeSelection();
                    setReplyingTo(null);
                    setReplyText('');
                  }}
                  className="h-7 text-xs"
                >
                  Cancel
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {!replyEditor && edit?.commentId !== comment.id && (
        <button
          onClick={() => {
            clearReplyRangeSelection();
            setReplyingTo(comment.id);
            setReplyText('');
          }}
          className="mt-2 text-xs text-muted-foreground hover:text-foreground flex items-center gap-1"
        >
          <Reply className="h-3 w-3" />
          Reply
        </button>
      )}
    </div>
  );
});
