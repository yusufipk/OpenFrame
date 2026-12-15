'use client';

import { LocalUploadPreview } from '@/components/local-upload-preview';
import { withRetryParam } from '@/lib/client/video-thumbnail';
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Play,
  MessageSquare,
  Clock,
  MoreVertical,
  Loader2,
  Link as LinkIcon,
  AlertCircle,
  CheckCircle2,
  Share2,
  Pencil,
  Plus,
  Trash2,
  CheckSquare,
  Check,
  FolderInput,
  ImageIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  parseVideoUrl,
  fetchVideoMetadata,
  getThumbnailUrl,
  type VideoSource,
} from '@/lib/video-providers';
import { MoveVideosDialog } from '@/components/move-videos-dialog';
import { cn } from '@/lib/utils';
import { isImageFile, uploadProjectImage } from '@/lib/client/project-image-upload';
import { isVideoFile, uploadProjectVideo } from '@/lib/client/project-video-upload';
import type { DirectUploadProvider } from '@/components/video-page/types';

interface VideoCardProps {
  video: {
    id: string;
    title: string;
    thumbnailUrl: string;
    currentVersion: number;
    commentCount: number;
    duration: string;
    lastUpdated: string;
    mediaType?: 'VIDEO' | 'IMAGE';
  };
  projectId: string;
  canManage: boolean;
  imageUploadsEnabled?: boolean;
  directUploadsEnabled?: boolean;
  directUploadProvider?: DirectUploadProvider;
  canSelect?: boolean;
  selectionMode?: boolean;
  selected?: boolean;
  onEnterSelectionMode?: () => void;
  onSelectedChange?: (selected: boolean) => void;
  onDeleted?: (videoId: string) => void;
}

export function VideoCard({
  video,
  projectId,
  canManage,
  imageUploadsEnabled = false,
  directUploadsEnabled = false,
  directUploadProvider = 'bunny',
  canSelect = false,
  selectionMode = false,
  selected = false,
  onEnterSelectionMode,
  onSelectedChange,
  onDeleted,
}: VideoCardProps) {
  const router = useRouter();
  const [imgError, setImgError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);

  // Edit dialog
  const [showEditDialog, setShowEditDialog] = useState(false);
  const [editTitle, setEditTitle] = useState(video.title);
  const [editDescription, setEditDescription] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [editError, setEditError] = useState('');

  // Add Version dialog
  const [showVersionDialog, setShowVersionDialog] = useState(false);
  const [versionUrl, setVersionUrl] = useState('');
  const [versionLabel, setVersionLabel] = useState('');
  const [versionSource, setVersionSource] = useState<VideoSource | null>(null);
  const [versionUrlError, setVersionUrlError] = useState('');
  const [isCreatingVersion, setIsCreatingVersion] = useState(false);
  const [versionFile, setVersionFile] = useState<File | null>(null);
  const [versionUploadProgress, setVersionUploadProgress] = useState(0);

  // Delete dialog
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // Move dialog
  const [showMoveDialog, setShowMoveDialog] = useState(false);
  // Bunny thumbnails arrive signed and on the right host from the server.
  const resolvedThumbnailUrl = video.thumbnailUrl || '';

  const handleEdit = async () => {
    setIsSaving(true);
    setEditError('');
    try {
      const res = await fetch(`/api/projects/${projectId}/videos/${video.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: editTitle.trim(),
          description: editDescription.trim() || null,
        }),
      });
      if (!res.ok) {
        const data = await res.json();
        setEditError(data.error || 'Failed to update video');
        return;
      }
      setShowEditDialog(false);
      router.refresh();
    } catch {
      setEditError('An unexpected error occurred');
    } finally {
      setIsSaving(false);
    }
  };

  const handleVersionUrlChange = (url: string) => {
    setVersionUrl(url);
    setVersionUrlError('');
    if (!url.trim()) {
      setVersionSource(null);
      return;
    }
    const source = parseVideoUrl(url);
    if (source) {
      setVersionSource(source);
    } else {
      setVersionSource(null);
      if (url.length > 10) setVersionUrlError('Unsupported URL');
    }
  };

  const handleCreateVersion = async () => {
    if (video.mediaType === 'IMAGE') {
      if (!imageUploadsEnabled) return;
      if (!versionFile || !isImageFile(versionFile)) return;
      setIsCreatingVersion(true);
      setVersionUrlError('');
      try {
        await uploadProjectImage(projectId, versionFile, {
          targetVideoId: video.id,
          versionLabel: versionLabel.trim(),
        });
        setShowVersionDialog(false);
        setVersionFile(null);
        setVersionLabel('');
        router.refresh();
      } catch (error) {
        setVersionUrlError(error instanceof Error ? error.message : 'Failed to upload image');
      } finally {
        setIsCreatingVersion(false);
      }
      return;
    }
    if (versionFile) {
      if (!directUploadsEnabled) return;
      setIsCreatingVersion(true);
      setVersionUrlError('');
      setVersionUploadProgress(0);
      try {
        const savedId = await uploadProjectVideo(projectId, versionFile, {
          provider: directUploadProvider,
          targetVideoId: video.id,
          versionLabel: versionLabel.trim() || null,
          onProgress: setVersionUploadProgress,
        });
        setShowVersionDialog(false);
        setVersionFile(null);
        setVersionUrl('');
        setVersionLabel('');
        setVersionSource(null);
        if (savedId) router.push(`/projects/${projectId}/videos/${savedId}`);
        else router.refresh();
      } catch (error) {
        setVersionUrlError(error instanceof Error ? error.message : 'Failed to upload video');
      } finally {
        setIsCreatingVersion(false);
        setVersionUploadProgress(0);
      }
      return;
    }
    if (!versionSource) return;
    setIsCreatingVersion(true);
    try {
      const meta = await fetchVideoMetadata(versionSource);
      const thumbnailUrl = getThumbnailUrl(versionSource, 'large');

      const res = await fetch(`/api/projects/${projectId}/videos/${video.id}/versions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoUrl: versionSource.originalUrl,
          providerId: versionSource.providerId,
          providerVideoId: versionSource.videoId,
          versionLabel: versionLabel.trim() || null,
          thumbnailUrl,
          duration: meta?.duration || null,
          setActive: true,
        }),
      });
      if (res.ok) {
        setShowVersionDialog(false);
        setVersionUrl('');
        setVersionLabel('');
        setVersionSource(null);
        router.refresh();
      } else {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setVersionUrlError(data?.error || 'Failed to create version');
      }
    } catch (err) {
      console.error('Failed to create version:', err);
      setVersionUrlError('Failed to create version');
    } finally {
      setIsCreatingVersion(false);
    }
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/videos/${video.id}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        setShowDeleteDialog(false);
        onDeleted?.(video.id);
        router.refresh();
      }
    } catch (err) {
      console.error('Failed to delete video:', err);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <>
      <div className="relative">
        {selectionMode && (
          <button
            type="button"
            role="checkbox"
            aria-checked={selected}
            aria-label={`Select ${video.title}`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onSelectedChange?.(!selected);
            }}
            className={cn(
              'absolute left-3 top-3 z-20 flex h-5 w-5 items-center justify-center rounded-sm border-2 transition-colors',
              selected
                ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                : 'border-border bg-background/95 text-transparent shadow-sm backdrop-blur hover:border-primary/50'
            )}
          >
            <Check className="h-3 w-3" strokeWidth={3} />
          </button>
        )}
        <Card
          className={cn(
            'group overflow-hidden transition-colors',
            selectionMode ? 'cursor-pointer' : 'hover:bg-accent/50 cursor-pointer',
            selected && selectionMode && 'ring-2 ring-primary/40 border-primary/30',
            isDeleting && 'pointer-events-none opacity-70'
          )}
          onClick={
            selectionMode
              ? (event) => {
                  event.preventDefault();
                  onSelectedChange?.(!selected);
                }
              : undefined
          }
        >
          {selectionMode ? (
            <div className="relative aspect-video bg-muted overflow-hidden">
              {imgError ? (
                <div className="absolute inset-0 flex flex-col items-center justify-center bg-muted/80">
                  <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-2" />
                  <span className="text-xs text-muted-foreground font-medium">
                    {video.mediaType === 'IMAGE' ? 'Loading image...' : 'Processing thumbnail...'}
                  </span>
                </div>
              ) : resolvedThumbnailUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={withRetryParam(resolvedThumbnailUrl, retryKey)}
                  alt={video.title}
                  className="absolute inset-0 w-full h-full object-cover"
                  onError={() => {
                    setImgError(true);
                    setTimeout(() => {
                      setRetryKey(Date.now());
                      setImgError(false);
                    }, 10000);
                  }}
                />
              ) : (
                <div className="absolute inset-0 flex items-center justify-center bg-muted/80 text-xs text-muted-foreground font-medium">
                  Thumbnail unavailable
                </div>
              )}
            </div>
          ) : (
            <Link href={`/projects/${projectId}/videos/${video.id}`}>
              {/* Thumbnail */}
              <div className="relative aspect-video bg-muted overflow-hidden">
                {imgError ? (
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-muted/80">
                    <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-2" />
                    <span className="text-xs text-muted-foreground font-medium">
                      {video.mediaType === 'IMAGE' ? 'Loading image...' : 'Processing thumbnail...'}
                    </span>
                    <span className="text-[11px] text-muted-foreground/90">
                      {video.mediaType === 'IMAGE'
                        ? 'Image may still be available'
                        : 'Video may already be playable'}
                    </span>
                  </div>
                ) : resolvedThumbnailUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={withRetryParam(resolvedThumbnailUrl, retryKey)}
                    alt={video.title}
                    className="absolute inset-0 w-full h-full object-cover transition-transform group-hover:scale-105"
                    onError={() => {
                      setImgError(true);
                      // Check again after 10 seconds in case Bunny is still processing
                      setTimeout(() => {
                        setRetryKey(Date.now());
                        setImgError(false);
                      }, 10000);
                    }}
                  />
                ) : (
                  <div className="absolute inset-0 flex items-center justify-center bg-muted/80 text-xs text-muted-foreground font-medium">
                    Thumbnail unavailable
                  </div>
                )}
                {!imgError && (
                  <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                    {video.mediaType === 'IMAGE' ? (
                      <ImageIcon className="h-12 w-12 text-white" />
                    ) : (
                      <Play className="h-12 w-12 text-white" fill="white" />
                    )}
                  </div>
                )}
              </div>
            </Link>
          )}

          <CardContent className="p-4">
            <div className="flex items-start justify-between gap-2">
              {selectionMode ? (
                <div className="min-w-0 flex-1">
                  <h3 className="font-medium truncate">{video.title}</h3>
                  <div className="flex items-center gap-3 mt-1 text-sm text-muted-foreground">
                    <span className="flex items-center gap-1">
                      <Badge variant="secondary" className="text-xs">
                        v{video.currentVersion}
                      </Badge>
                      {video.mediaType === 'IMAGE' ? (
                        <span className="text-xs">Image</span>
                      ) : (
                        <span className="text-xs">{video.duration}</span>
                      )}
                    </span>
                    <span className="flex items-center gap-1">
                      <MessageSquare className="h-3.5 w-3.5" />
                      {video.commentCount}
                    </span>
                    <span className="flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5" />
                      {video.lastUpdated}
                    </span>
                  </div>
                </div>
              ) : (
                <Link href={`/projects/${projectId}/videos/${video.id}`} className="min-w-0 flex-1">
                  <h3 className="font-medium truncate">{video.title}</h3>
                  <div className="flex items-center gap-3 mt-1 text-sm text-muted-foreground">
                    <span className="flex items-center gap-1">
                      <Badge variant="secondary" className="text-xs">
                        v{video.currentVersion}
                      </Badge>
                      {video.mediaType === 'IMAGE' ? (
                        <span className="text-xs">Image</span>
                      ) : (
                        <span className="text-xs">{video.duration}</span>
                      )}
                    </span>
                    <span className="flex items-center gap-1">
                      <MessageSquare className="h-3.5 w-3.5" />
                      {video.commentCount}
                    </span>
                    <span className="flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5" />
                      {video.lastUpdated}
                    </span>
                  </div>
                </Link>
              )}

              {canManage && !selectionMode ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 shrink-0"
                      aria-label={`Actions for ${video.title}`}
                      onClick={(e) => e.stopPropagation()}
                      disabled={isDeleting}
                    >
                      <MoreVertical className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {canSelect && (
                      <DropdownMenuItem onSelect={() => onEnterSelectionMode?.()}>
                        <CheckSquare className="mr-2 h-4 w-4" />
                        Select
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem asChild>
                      <Link href={`/projects/${projectId}/videos/${video.id}/share`}>
                        <Share2 className="mr-2 h-4 w-4" />
                        Share
                      </Link>
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setShowEditDialog(true)}>
                      <Pencil className="mr-2 h-4 w-4" />
                      Edit
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setShowVersionDialog(true)}>
                      <Plus className="mr-2 h-4 w-4" />
                      Add Version
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setShowMoveDialog(true)}>
                      <FolderInput className="mr-2 h-4 w-4" />
                      Move to project
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-destructive"
                      onSelect={() => setShowDeleteDialog(true)}
                    >
                      <Trash2 className="mr-2 h-4 w-4" />
                      Delete
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : canSelect && !selectionMode ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <MoreVertical className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => onEnterSelectionMode?.()}>
                      <CheckSquare className="mr-2 h-4 w-4" />
                      Select
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          </CardContent>
        </Card>

        {isDeleting && (
          <div className="absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-background/60 backdrop-blur-[1px]">
            <div className="flex items-center gap-2 rounded-full border bg-card px-3 py-1.5 text-sm font-medium shadow-sm">
              <Loader2 className="h-4 w-4 animate-spin" />
              Deleting...
            </div>
          </div>
        )}
      </div>

      {/* Edit Dialog */}
      <Dialog open={showEditDialog} onOpenChange={setShowEditDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit {video.mediaType === 'IMAGE' ? 'Image' : 'Video'}</DialogTitle>
            <DialogDescription>Update the title and description.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div className="space-y-2">
              <Label>Title</Label>
              <Input
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                disabled={isSaving}
              />
            </div>
            <div className="space-y-2">
              <Label>Description (optional)</Label>
              <Textarea
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                rows={3}
                disabled={isSaving}
              />
            </div>
            {editError && (
              <p className="text-sm text-destructive flex items-center gap-1">
                <AlertCircle className="h-4 w-4" />
                {editError}
              </p>
            )}
            <Button
              onClick={handleEdit}
              disabled={!editTitle.trim() || isSaving}
              className="w-full"
            >
              {isSaving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Save Changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Add Version Dialog */}
      <Dialog
        open={showVersionDialog}
        onOpenChange={(open) => {
          // Closing mid-upload would hide the progress of an upload that keeps running.
          if (!open && isCreatingVersion) return;
          setShowVersionDialog(open);
          if (!open) {
            setVersionFile(null);
            setVersionUrlError('');
          }
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add New Version</DialogTitle>
            <DialogDescription>
              Upload a new version of &quot;{video.title}&quot;. The new version will become active.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div className="space-y-2">
              <Label>{video.mediaType === 'IMAGE' ? 'Image File' : 'Video URL'}</Label>
              {video.mediaType === 'IMAGE' ? (
                <Input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  disabled={isCreatingVersion || !imageUploadsEnabled}
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null;
                    if (file && !isImageFile(file)) {
                      setVersionUrlError('Choose a PNG, JPEG, or WebP image');
                      setVersionFile(null);
                    } else {
                      setVersionFile(file);
                      setVersionUrlError('');
                    }
                  }}
                />
              ) : (
                <div className="relative">
                  <LinkIcon className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input
                    placeholder="https://youtube.com/watch?v=..."
                    value={versionUrl}
                    onChange={(e) => handleVersionUrlChange(e.target.value)}
                    className="pl-10"
                    disabled={isCreatingVersion || !!versionFile}
                  />
                </div>
              )}
              {video.mediaType !== 'IMAGE' && directUploadsEnabled && (
                <div className="space-y-2 pt-2">
                  <Label htmlFor={`version-file-${video.id}`}>Or upload a file</Label>
                  <Input
                    id={`version-file-${video.id}`}
                    type="file"
                    accept="video/*,.mkv,.mov,.m4v"
                    disabled={isCreatingVersion}
                    onChange={(event) => {
                      const file = event.target.files?.[0] ?? null;
                      if (file && !isVideoFile(file)) {
                        setVersionUrlError('Choose a video file');
                        setVersionFile(null);
                      } else {
                        setVersionFile(file);
                        setVersionUrlError('');
                      }
                    }}
                  />
                </div>
              )}
              {versionUrlError && (
                <p className="text-sm text-destructive flex items-center gap-1">
                  <AlertCircle className="h-4 w-4" />
                  {versionUrlError}
                </p>
              )}
              {isCreatingVersion && video.mediaType !== 'IMAGE' && (
                <LocalUploadPreview
                  projectId={projectId}
                  file={versionFile}
                  progress={versionUploadProgress}
                />
              )}
              {video.mediaType !== 'IMAGE' && versionSource && !versionFile && (
                <p className="text-sm text-green-600 flex items-center gap-1">
                  <CheckCircle2 className="h-4 w-4" />
                  {versionSource.providerId.charAt(0).toUpperCase() +
                    versionSource.providerId.slice(1)}{' '}
                  video detected
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label>Version Label (optional)</Label>
              <Input
                placeholder="e.g. Final Cut, Review Round 2"
                value={versionLabel}
                onChange={(e) => setVersionLabel(e.target.value)}
                disabled={isCreatingVersion}
              />
            </div>
            <Button
              onClick={handleCreateVersion}
              disabled={
                (video.mediaType === 'IMAGE'
                  ? !versionFile || !imageUploadsEnabled
                  : !versionSource && !versionFile) || isCreatingVersion
              }
              className="w-full"
            >
              {isCreatingVersion && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {isCreatingVersion && versionUploadProgress > 0
                ? `Uploading… ${versionUploadProgress}%`
                : `Add Version ${video.currentVersion + 1}`}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete &quot;{video.title}&quot;?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete this {video.mediaType === 'IMAGE' ? 'image' : 'video'},
              all its versions, and all comments. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={isDeleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isDeleting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Move to another project */}
      <MoveVideosDialog
        open={showMoveDialog}
        onOpenChange={setShowMoveDialog}
        projectId={projectId}
        videoIds={[video.id]}
        onMoved={() => onDeleted?.(video.id)}
      />
    </>
  );
}
