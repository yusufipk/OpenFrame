'use client';

import { LocalUploadPreview } from '@/components/local-upload-preview';
import { memo } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileVideo,
  Link as LinkIcon,
  Loader2,
  Plus,
  UploadCloud,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { VideoSource } from '@/lib/video-providers';
import { isImageFile } from '@/lib/client/project-image-upload';
import { isVideoFile } from '@/lib/client/project-video-upload';
import { DriveImportButton } from '@/components/drive-import/drive-import-button';

interface VersionActionsDialogProps {
  mediaType?: 'VIDEO' | 'IMAGE';
  imageUploadsEnabled?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  directUploadsEnabled: boolean;
  newVersionMode: 'url' | 'file';
  onNewVersionModeChange: (mode: 'url' | 'file') => void;
  newVersionUrl: string;
  onNewVersionUrlChange: (url: string) => void;
  newVersionUrlError: string;
  newVersionSource: VideoSource | null;
  newVersionFile: File | null;
  onNewVersionFileChange: (file: File | null) => void;
  newVersionLabel: string;
  onNewVersionLabelChange: (label: string) => void;
  newVersionUploadStatus: string;
  newVersionUploadProgress: number;
  isCreatingVersion: boolean;
  versionsCount: number;
  onCreateVersion: () => void;
  /** Both set: the dialog also offers a new version from Google Drive. */
  projectId?: string;
  videoId?: string;
  onDriveImportStarted?: () => void;
}

export const VersionActionsDialog = memo(function VersionActionsDialog({
  open,
  mediaType = 'VIDEO',
  imageUploadsEnabled = false,
  onOpenChange,
  directUploadsEnabled,
  newVersionMode,
  onNewVersionModeChange,
  newVersionUrl,
  onNewVersionUrlChange,
  newVersionUrlError,
  newVersionSource,
  newVersionFile,
  onNewVersionFileChange,
  newVersionLabel,
  onNewVersionLabelChange,
  newVersionUploadStatus,
  newVersionUploadProgress,
  isCreatingVersion,
  versionsCount,
  onCreateVersion,
  projectId,
  videoId,
  onDriveImportStarted,
}: VersionActionsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Plus className="h-4 w-4 mr-1" />
          New Version
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add New Version</DialogTitle>
          <DialogDescription>
            Upload a new version of this {mediaType === 'IMAGE' ? 'image' : 'video'}. The new
            version will become active.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 mt-2">
          <Tabs
            value={mediaType === 'IMAGE' ? 'file' : newVersionMode}
            onValueChange={(v) => onNewVersionModeChange(v as 'url' | 'file')}
            className="mb-2"
          >
            <TabsList
              className={`grid w-full ${mediaType === 'IMAGE' || !directUploadsEnabled ? 'grid-cols-1' : 'grid-cols-2'}`}
            >
              {mediaType === 'VIDEO' ? <TabsTrigger value="url">Link URL</TabsTrigger> : null}
              {(mediaType === 'IMAGE' && imageUploadsEnabled) ||
              (mediaType === 'VIDEO' && directUploadsEnabled) ? (
                <TabsTrigger value="file">Upload File</TabsTrigger>
              ) : null}
            </TabsList>
          </Tabs>

          {mediaType === 'VIDEO' && directUploadsEnabled && projectId && videoId ? (
            <DriveImportButton
              projectId={projectId}
              targetVideoId={videoId}
              disabled={isCreatingVersion}
              onBeforePick={() => onOpenChange(false)}
              onStarted={() => onDriveImportStarted?.()}
            />
          ) : null}

          {mediaType === 'VIDEO' && newVersionMode === 'url' ? (
            <div className="space-y-2">
              <Label htmlFor="versionUrl">Video URL</Label>
              <div className="relative">
                <LinkIcon className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  id="versionUrl"
                  placeholder="https://youtube.com/watch?v=..."
                  value={newVersionUrl}
                  onChange={(e) => onNewVersionUrlChange(e.target.value)}
                  className="pl-10"
                  disabled={isCreatingVersion}
                />
              </div>
              {newVersionUrlError && (
                <p className="text-sm text-destructive flex items-center gap-1">
                  <AlertCircle className="h-4 w-4" />
                  {newVersionUrlError}
                </p>
              )}
              {newVersionSource && (
                <p className="text-sm text-green-600 flex items-center gap-1">
                  <CheckCircle2 className="h-4 w-4" />
                  {newVersionSource.providerId.charAt(0).toUpperCase() +
                    newVersionSource.providerId.slice(1)}{' '}
                  video detected
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <Label htmlFor="versionFile">
                {mediaType === 'IMAGE' ? 'Image File' : 'Video File'}
              </Label>
              <div className="flex items-center justify-center w-full">
                <label
                  htmlFor="versionFile"
                  className={`flex flex-col items-center justify-center w-full h-32 border-2 border-dashed rounded-lg cursor-pointer bg-muted/30 hover:bg-muted/50 transition-colors ${newVersionFile ? 'border-primary' : 'border-border'}`}
                >
                  <div className="flex flex-col items-center justify-center pt-5 pb-6">
                    {newVersionFile ? (
                      <>
                        <FileVideo className="w-8 h-8 mb-2 text-primary" />
                        <p className="mb-1 text-sm text-foreground font-medium truncate max-w-[200px]">
                          {newVersionFile.name}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {(newVersionFile.size / (1024 * 1024)).toFixed(2)} MB
                        </p>
                      </>
                    ) : (
                      <>
                        <UploadCloud className="w-8 h-8 mb-2 text-muted-foreground" />
                        <p className="mb-1 text-sm text-muted-foreground">
                          <span className="font-semibold">Click to upload</span> or drag and drop
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {mediaType === 'IMAGE'
                            ? 'PNG, JPEG, or WebP, up to 20 MiB and 20 megapixels'
                            : 'MP4, WebM, or OGG'}
                        </p>
                      </>
                    )}
                  </div>
                  <input
                    id="versionFile"
                    type="file"
                    accept={mediaType === 'IMAGE' ? 'image/png,image/jpeg,image/webp' : 'video/*'}
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file && (mediaType === 'IMAGE' ? isImageFile(file) : isVideoFile(file))) {
                        onNewVersionFileChange(file);
                      } else {
                        toast.error(
                          mediaType === 'IMAGE'
                            ? 'Choose a PNG, JPEG, or WebP image'
                            : 'Please select a valid video file'
                        );
                      }
                    }}
                    disabled={isCreatingVersion || (mediaType === 'IMAGE' && !imageUploadsEnabled)}
                  />
                </label>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <Label htmlFor="versionLabel">Version Label (optional)</Label>
            <Input
              id="versionLabel"
              placeholder="e.g. Final Cut, Review Round 2"
              value={newVersionLabel}
              onChange={(e) => onNewVersionLabelChange(e.target.value)}
              disabled={isCreatingVersion}
            />
          </div>

          {isCreatingVersion && newVersionMode === 'file' && mediaType !== 'IMAGE' && (
            <LocalUploadPreview
              projectId={projectId}
              file={newVersionFile}
              progress={newVersionUploadProgress}
            />
          )}
          {newVersionUploadStatus && (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">{newVersionUploadStatus}</p>
              {newVersionUploadProgress > 0 && newVersionUploadProgress < 100 && (
                <div className="w-full bg-secondary rounded-full h-2">
                  <div
                    className="bg-primary h-2 rounded-full transition-all"
                    style={{ width: `${newVersionUploadProgress}%` }}
                  ></div>
                </div>
              )}
            </div>
          )}

          <Button
            onClick={onCreateVersion}
            disabled={
              (mediaType === 'VIDEO' && newVersionMode === 'url' && !newVersionSource) ||
              (mediaType === 'IMAGE' && !imageUploadsEnabled) ||
              ((mediaType === 'IMAGE' || newVersionMode === 'file') && !newVersionFile) ||
              isCreatingVersion
            }
            className="w-full"
          >
            {isCreatingVersion && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Add Version {versionsCount + 1}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
});
