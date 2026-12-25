'use client';

import type { CommentExportFormat, NleExportOptions, NleFormat } from '@/lib/nle-comment-export';

import {
  memo,
  startTransition,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Clapperboard,
  ChevronDown,
  Download,
  FileText,
  FolderOpen,
  Loader2,
  MessageSquare,
} from 'lucide-react';
import { NleExportDialog } from '@/components/video-page/nle-export-dialog';
import {
  EditorSyncDialog,
  useCanCreateApiToken,
  type EditorPlugin,
  type EditorPluginTarget,
} from '@/components/video-page/editor-sync-dialog';
import { DavinciResolveIcon, PremiereProIcon } from '@/components/video-page/editor-icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import {
  CommentThread,
  type CommentEditor,
  type ReplyEditor,
  type VoicePlayback,
} from '@/components/video-page/comment-thread';
import type { ImageAttachTarget } from '@/components/video-page/hooks/use-comment-actions';
import type {
  Comment,
  CommentImage,
  CommentReply,
  CommentTag,
  Version,
  VideoAsset,
} from '@/components/video-page/types';

export interface CommentsPaneProps {
  uploading?: boolean;
  savingUpload?: boolean;
  isImage?: boolean;
  showComments: boolean;
  comments: Comment[];
  filteredComments: Comment[];
  sortedComments: Comment[];
  showResolved: boolean;
  handleToggleShowResolved: () => void;
  activeVersion: Version | undefined;
  isGuest: boolean;
  // Set on a project's video page, where the editor plugins can address the video.
  // canDownload is the caller's right to download this video's media.
  editorTarget?: EditorPluginTarget;
  isExportingCsv: boolean;
  isExportingPdf: boolean;
  isExportingNle?: boolean;
  handleExportComments: (format: CommentExportFormat, options?: NleExportOptions) => void;
  canResolveComments: boolean;
  handleResolveComment: (commentId: string, currentlyResolved: boolean) => void;
  handleSeekToTimestamp: (
    timestamp: number,
    annotation?: string | null,
    options?: { pauseAfterSeek?: boolean; timestampEnd?: number | null; commentId?: string }
  ) => void;
  currentUserId: string | null;
  projectOwnerId: string;
  editingCommentId: string | null;
  startEditingComment: (comment: Comment) => void;
  startEditingReply: (reply: CommentReply) => void;
  cancelEditingComment: () => void;
  editText: string;
  setEditText: (value: string) => void;
  editTagId: string | null | undefined;
  setEditTagId: (value: string | null | undefined) => void;
  editImageUrls: string[];
  editImageFiles: File[];
  editImageInputRef: RefObject<HTMLInputElement | null>;
  removeEditImageUrl: (url: string) => void;
  onStartEditAnnotation: () => void;
  isSubmittingEdit: boolean;
  availableTags: CommentTag[];
  handleEditComment: (commentId: string) => void;
  handleDeleteComment: (commentId: string) => void;
  playVoice: (commentId: string, voiceUrl: string, knownDuration?: number) => void;
  downloadVoice: (commentId: string, voiceUrl: string, baseName: string) => void;
  downloadingVoiceIds: ReadonlySet<string>;
  /** Same gate as the video and asset downloads: a project or share link with
   * downloads disabled must not offer to save voice notes either. */
  canDownloadVoiceNotes: boolean;
  playingVoiceId: string | null;
  voiceProgress: number;
  voiceCurrentTime: number;
  voicePlaybackRate: number;
  toggleVoiceSpeed: () => void;
  formatTime: (seconds: number) => string;
  onOpenCommentImage: (commentId: string, image: CommentImage) => void;
  onOpenCommentAudio: (commentId: string, url: string) => void;
  attachmentCommentCounts: Record<string, number>;
  replyingTo: string | null;
  setReplyingTo: (id: string | null) => void;
  replyText: string;
  setReplyText: (value: string) => void;
  replyRangeStart: number | null;
  replyRangeEnd: number | null;
  toggleReplyRangeSelection: () => void;
  clearReplyRangeSelection: () => void;
  handleReplyComment: (
    parentId: string,
    voiceData?: { url: string; duration: number },
    imageUrls?: string[]
  ) => void;
  startReplyRecording: () => void;
  isReplyRecording: boolean;
  replyRecordingTime: number;
  stopReplyRecording: () => void;
  cancelReplyRecording: () => void;
  replyAudioBlob: Blob | null;
  replyImageFiles: File[];
  replyImageInputRef: RefObject<HTMLInputElement | null>;
  removeImageFile: (index: number, target: ImageAttachTarget) => void;
  handleImageSelect: (e: React.ChangeEvent<HTMLInputElement>, target?: ImageAttachTarget) => void;
  handlePaste: (e: React.ClipboardEvent<HTMLTextAreaElement>, target?: ImageAttachTarget) => void;
  handleDrop: (e: React.DragEvent<HTMLDivElement>, target?: ImageAttachTarget) => void;
  submitReplyWithMedia: (parentId: string) => void;
  isSubmittingReply: boolean;
  isUploadingReplyAudio: boolean;
  isUploadingReplyImage: boolean;
  composer: ReactNode;
  assets: VideoAsset[];
  onAssetMentionClick: (assetId: string) => void;
  activePane: 'comments' | 'assets';
  setActivePane: (pane: 'comments' | 'assets') => void;
  assetsPane: ReactNode;
}

/** More threads than the pane shows at once, on any screen. */
const FIRST_THREADS = 20;

/**
 * Mounts a long list in two steps. The top of it is on screen at once, and the rest follows by
 * itself in slices that leave the page free to react, so the player and the composer do not wait
 * for threads far below. Only the first render of a list is split: a list that grows later keeps
 * every thread it has, with its menus, editors and focus. Give it a key per version.
 */
function ThreadList({ children }: { children: ReactElement[] }) {
  const [complete, setComplete] = useState(children.length <= FIRST_THREADS);
  useEffect(() => {
    if (!complete) startTransition(() => setComplete(true));
  }, [complete]);
  return complete ? children : children.slice(0, FIRST_THREADS);
}

/** Whether an id is this comment's or one of its replies'. */
function inThread(comment: Comment, id: string | null): boolean {
  return (
    id !== null && (id === comment.id || Boolean(comment.replies?.some((reply) => reply.id === id)))
  );
}

export const CommentsPane = memo(function CommentsPane({
  uploading = false,
  savingUpload = false,
  isImage = false,
  showComments,
  comments,
  filteredComments,
  sortedComments,
  showResolved,
  handleToggleShowResolved,
  activeVersion,
  isGuest,
  editorTarget,
  isExportingCsv,
  isExportingPdf,
  isExportingNle = false,
  handleExportComments,
  canResolveComments,
  handleResolveComment,
  handleSeekToTimestamp,
  currentUserId,
  projectOwnerId,
  editingCommentId,
  startEditingComment,
  startEditingReply,
  cancelEditingComment,
  editText,
  setEditText,
  editTagId,
  setEditTagId,
  editImageUrls,
  editImageFiles,
  editImageInputRef,
  removeEditImageUrl,
  onStartEditAnnotation,
  isSubmittingEdit,
  availableTags,
  handleEditComment,
  handleDeleteComment,
  playVoice,
  downloadVoice,
  downloadingVoiceIds,
  canDownloadVoiceNotes,
  playingVoiceId,
  voiceProgress,
  voiceCurrentTime,
  voicePlaybackRate,
  toggleVoiceSpeed,
  formatTime,
  onOpenCommentImage,
  onOpenCommentAudio,
  attachmentCommentCounts,
  replyingTo,
  setReplyingTo,
  replyText,
  setReplyText,
  replyRangeStart,
  replyRangeEnd,
  toggleReplyRangeSelection,
  clearReplyRangeSelection,
  handleReplyComment,
  startReplyRecording,
  isReplyRecording,
  replyRecordingTime,
  stopReplyRecording,
  cancelReplyRecording,
  replyAudioBlob,
  replyImageFiles,
  replyImageInputRef,
  removeImageFile,
  handleImageSelect,
  handlePaste,
  handleDrop,
  submitReplyWithMedia,
  isSubmittingReply,
  isUploadingReplyAudio,
  isUploadingReplyImage,
  composer,
  assets,
  onAssetMentionClick,
  activePane,
  setActivePane,
  assetsPane,
}: CommentsPaneProps) {
  const [nleFormat, setNleFormat] = useState<NleFormat | null>(null);
  const [editorPlugin, setEditorPlugin] = useState<EditorPlugin | null>(null);
  const showEditorPlugins = !isImage && !isGuest && !!editorTarget;
  const canCreateToken = useCanCreateApiToken(showEditorPlugins);
  // The plugins need a token and put the review into the cut, so they follow the
  // token rule and the media download rule together. Only a definite "no" from the
  // token check greys them out; while it loads or if it fails, the server still
  // enforces both rules.
  const editorPluginsAllowed = !!editorTarget?.canDownload && canCreateToken !== false;
  const editorPluginOptions = [
    { id: 'premiere' as const, app: 'Premiere Pro', Icon: PremiereProIcon },
    { id: 'resolve' as const, app: 'DaVinci Resolve', Icon: DavinciResolveIcon },
  ];
  const [isPaneDraggingOver, setIsPaneDraggingOver] = useState(false);
  // Both panes share one scroll container, so each pane's offset is kept separately and
  // put back on a switch; otherwise visiting Assets loses the reader's place in the comments.
  const paneScrollRef = useRef<HTMLDivElement>(null);
  const paneScrollTopRef = useRef<Record<'comments' | 'assets', number>>({
    comments: 0,
    assets: 0,
  });
  useLayoutEffect(() => {
    if (paneScrollRef.current) {
      paneScrollRef.current.scrollTop = paneScrollTopRef.current[activePane];
    }
  }, [activePane]);
  const replyRangeButtonLabel =
    replyRangeStart === null || replyRangeEnd !== null ? 'Set In' : 'Set Out';
  const replyRangeLabel =
    replyRangeStart !== null
      ? replyRangeEnd !== null
        ? `${formatTime(replyRangeStart)} - ${formatTime(replyRangeEnd)}`
        : `In ${formatTime(replyRangeStart)}`
      : null;

  const attachmentHandlers = { handlePaste, handleImageSelect, removeImageFile };
  const commentEditor: CommentEditor | null =
    editingCommentId === null
      ? null
      : {
          ...attachmentHandlers,
          commentId: editingCommentId,
          editText,
          setEditText,
          editTagId,
          setEditTagId,
          availableTags,
          editImageUrls,
          editImageFiles,
          removeEditImageUrl,
          onStartEditAnnotation,
          isSubmittingEdit,
          handleEditComment,
          cancelEditingComment,
        };
  const replyEditor: ReplyEditor = {
    ...attachmentHandlers,
    replyText,
    replyRangeStart,
    replyRangeButtonLabel,
    replyRangeLabel,
    toggleReplyRangeSelection,
    handleReplyComment,
    startReplyRecording,
    isReplyRecording,
    replyRecordingTime,
    stopReplyRecording,
    cancelReplyRecording,
    replyAudioBlob,
    replyImageFiles,
    submitReplyWithMedia,
    isSubmittingReply,
    isUploadingReplyAudio,
    isUploadingReplyImage,
  };
  const voicePlayback: VoicePlayback = {
    playingVoiceId,
    voiceProgress,
    voiceCurrentTime,
    voicePlaybackRate,
    toggleVoiceSpeed,
  };

  return (
    <>
      <div
        className={cn(
          'bg-card flex flex-col overflow-hidden relative',
          // Below the player on a stacked layout, beside it when there is width.
          'flex-1 min-h-72 border-t wide:min-h-0 wide:flex-none wide:w-80 wide:shrink-0 wide:border-t-0 wide:border-l',
          !showComments && 'hidden'
        )}
        inert={savingUpload}
        onDragOver={(e) => {
          if (activePane !== 'comments') return;
          e.preventDefault();
          setIsPaneDraggingOver(true);
        }}
        onDragEnter={(e) => {
          if (activePane !== 'comments') return;
          e.preventDefault();
          setIsPaneDraggingOver(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsPaneDraggingOver(false);
        }}
        onDrop={(e) => {
          setIsPaneDraggingOver(false);
          if (activePane !== 'comments') return;
          handleDrop(
            e,
            editingCommentId !== null ? 'edit' : replyingTo !== null ? 'reply' : 'comment'
          );
        }}
      >
        {isPaneDraggingOver && (
          <div className="absolute inset-0 z-20 flex items-center justify-center border-2 border-dashed border-primary bg-primary/10 pointer-events-none">
            <p className="text-sm font-medium text-primary">Drop images to attach</p>
          </div>
        )}
        <div className="shrink-0 p-3 wide:p-4 border-b flex flex-wrap items-center gap-2 cramped:group-has-[textarea:focus]/page:hidden">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex items-center gap-1 min-w-0 overflow-x-auto">
              <Button
                variant={activePane === 'comments' ? 'default' : 'ghost'}
                size="sm"
                className="h-8 shrink-0"
                onClick={() => setActivePane('comments')}
              >
                <MessageSquare className="h-4 w-4 mr-1" />
                Comments
                <Badge variant="secondary" className="ml-2">
                  {comments.length}
                </Badge>
              </Button>
              {!uploading && (
                <Button
                  variant={activePane === 'assets' ? 'default' : 'ghost'}
                  size="sm"
                  className="h-8 shrink-0"
                  onClick={() => setActivePane('assets')}
                >
                  <FolderOpen className="h-4 w-4 sm:mr-1" />
                  {/* Icon only on a phone, so the filters fit on the same row as the tabs. */}
                  <span className="sr-only sm:not-sr-only">Assets</span>
                  <Badge variant="secondary" className="ml-2">
                    {assets.length}
                  </Badge>
                </Button>
              )}
            </div>
          </div>

          {!uploading && activePane === 'comments' && (
            <div className="ml-auto flex items-center justify-end gap-2">
              {showEditorPlugins &&
                editorPluginOptions.map(({ id, app, Icon }) => (
                  // aria-disabled rather than disabled, so the "no access" tooltip still shows.
                  <Button
                    key={id}
                    variant="outline"
                    size="sm"
                    className={cn(
                      'hidden h-8 w-8 p-0 sm:inline-flex',
                      !editorPluginsAllowed && 'cursor-not-allowed opacity-40'
                    )}
                    disabled={!activeVersion}
                    aria-disabled={!editorPluginsAllowed}
                    onClick={() => {
                      if (editorPluginsAllowed) setEditorPlugin(id);
                    }}
                    aria-label={
                      editorPluginsAllowed
                        ? `Add comments to the ${app} timeline`
                        : `Add comments to the ${app} timeline: you don't have access`
                    }
                    title={
                      editorPluginsAllowed
                        ? `Add comments to the ${app} timeline`
                        : "You don't have access"
                    }
                  >
                    <Icon className="size-4" />
                  </Button>
                ))}
              <Button
                variant={showResolved ? 'default' : 'outline'}
                size="sm"
                className="h-8"
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleShowResolved();
                }}
              >
                Resolved
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 px-2"
                    disabled={!activeVersion || isExportingCsv || isExportingPdf || isExportingNle}
                    aria-label="Download comments"
                    title="Download comments"
                  >
                    {isExportingCsv || isExportingPdf || isExportingNle ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Download className="h-4 w-4" />
                    )}
                    <ChevronDown className="hidden h-4 w-4 ml-0.5 sm:block" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" collisionPadding={12} className="min-w-64">
                  <DropdownMenuItem
                    disabled={
                      !activeVersion ||
                      isGuest ||
                      isExportingCsv ||
                      isExportingPdf ||
                      isExportingNle
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      handleExportComments('csv');
                    }}
                    title={
                      isGuest
                        ? 'CSV export requires an authenticated account'
                        : 'Download comments as CSV'
                    }
                  >
                    <Download className="h-4 w-4 mr-2" />
                    Download CSV
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!activeVersion || isExportingCsv || isExportingPdf || isExportingNle}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleExportComments('pdf');
                    }}
                    title="Download comments as PDF"
                  >
                    <FileText className="h-4 w-4 mr-2" />
                    Download PDF
                  </DropdownMenuItem>
                  {showEditorPlugins && (
                    <>
                      <DropdownMenuSeparator />
                      {editorPluginOptions.map(({ id, app, Icon }) => (
                        <DropdownMenuItem
                          key={id}
                          disabled={!activeVersion || !editorPluginsAllowed}
                          onSelect={() => setEditorPlugin(id)}
                        >
                          <Icon className="h-4 w-4 mr-2" />
                          <span className="flex flex-col">
                            {app}: add to timeline
                            {!editorPluginsAllowed && (
                              <span className="text-xs text-muted-foreground">
                                You don&apos;t have access
                              </span>
                            )}
                          </span>
                        </DropdownMenuItem>
                      ))}
                    </>
                  )}
                  {!isImage && !isGuest && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        disabled={!activeVersion || isExportingNle}
                        onSelect={() => setNleFormat('edl')}
                      >
                        <Clapperboard className="h-4 w-4 mr-2" />
                        DaVinci Resolve (EDL)
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!activeVersion || isExportingNle}
                        onSelect={() => setNleFormat('xml')}
                      >
                        <Clapperboard className="h-4 w-4 mr-2" />
                        Adobe Premiere (XML)
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              <NleExportDialog
                format={nleFormat}
                onClose={() => setNleFormat(null)}
                onExport={handleExportComments}
              />
              {editorTarget && (
                <EditorSyncDialog
                  editor={editorPlugin}
                  projectId={editorTarget.projectId}
                  videoId={editorTarget.videoId}
                  onClose={() => setEditorPlugin(null)}
                />
              )}
            </div>
          )}
        </div>

        <div
          ref={paneScrollRef}
          className="flex-1 overflow-y-auto"
          onScroll={(e) => {
            paneScrollTopRef.current[activePane] = e.currentTarget.scrollTop;
          }}
        >
          <div
            className={cn(activePane === 'assets' ? 'block p-4' : 'hidden')}
            aria-hidden={activePane !== 'assets'}
          >
            {assetsPane}
          </div>

          <div
            className={cn(activePane === 'comments' ? 'block p-4 space-y-3' : 'hidden')}
            aria-hidden={activePane !== 'comments'}
          >
            {filteredComments.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground">
                <MessageSquare className="h-8 w-8 mx-auto mb-2 opacity-50" />
                <p>No comments yet</p>
                <p className="text-sm">
                  {uploading
                    ? 'Comments will be posted when the upload finishes.'
                    : 'Be the first to leave feedback!'}
                </p>
              </div>
            ) : (
              <ThreadList key={activeVersion?.id}>
                {sortedComments.map((comment) => (
                  <CommentThread
                    key={comment.id}
                    comment={comment}
                    uploading={uploading}
                    isImage={isImage}
                    edit={inThread(comment, editingCommentId) ? commentEditor : null}
                    replyEditor={replyingTo === comment.id ? replyEditor : null}
                    voice={
                      inThread(comment, playingVoiceId) ||
                      (playingVoiceId === 'reply-preview' && replyingTo === comment.id)
                        ? voicePlayback
                        : null
                    }
                    canResolveComments={canResolveComments}
                    handleResolveComment={handleResolveComment}
                    handleSeekToTimestamp={handleSeekToTimestamp}
                    currentUserId={currentUserId}
                    projectOwnerId={projectOwnerId}
                    startEditingComment={startEditingComment}
                    startEditingReply={startEditingReply}
                    handleDeleteComment={handleDeleteComment}
                    playVoice={playVoice}
                    downloadVoice={downloadVoice}
                    downloadingVoiceIds={downloadingVoiceIds}
                    canDownloadVoiceNotes={canDownloadVoiceNotes}
                    formatTime={formatTime}
                    onOpenCommentImage={onOpenCommentImage}
                    onOpenCommentAudio={onOpenCommentAudio}
                    attachmentCommentCounts={attachmentCommentCounts}
                    setReplyingTo={setReplyingTo}
                    setReplyText={setReplyText}
                    clearReplyRangeSelection={clearReplyRangeSelection}
                    assets={assets}
                    onAssetMentionClick={onAssetMentionClick}
                    editImageInputRef={editImageInputRef}
                    replyImageInputRef={replyImageInputRef}
                  />
                ))}
              </ThreadList>
            )}
          </div>
        </div>

        {activePane === 'comments' ? composer : null}
      </div>
    </>
  );
});
