'use client';

import dynamic from 'next/dynamic';
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Dialog } from 'radix-ui';
import { ArrowLeft, Loader2, MonitorPlay } from 'lucide-react';
import { Button } from '@/components/ui/button';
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
import { readReview, subscribeReview, updateReview } from '@/lib/client/upload-review';
import type { VideoData } from '@/components/video-page/types';
import { suspendAttachments, resumeAttachments } from '@/lib/client/upload-attachments';
import { beginUnloadGuard } from '@/lib/client/unload-guard';

// Keep the upload owner mounted while the normal review page owns the viewport.
// Navigating to a server route before the save would tear down the upload.
const ReviewPage = dynamic(
  () => import('@/components/video-page-content').then((m) => m.VideoPageContent),
  {
    loading: () => (
      <div className="grid h-full place-items-center">
        <Loader2 className="animate-spin" aria-label="Loading review" />
      </div>
    ),
  }
);

export function LocalUploadPreview({
  file,
  progress,
  projectId,
}: {
  projectId?: string;
  file?: File | null;
  progress: number;
}) {
  const [open, setOpen] = useState(true);
  const [confirmBack, setConfirmBack] = useState(false);
  useEffect(() => (file ? beginUnloadGuard() : undefined), [file]);
  useLayoutEffect(() => {
    if (!file) return;
    const comments = resumeAttachments(file, readReview(file)?.comments ?? []);
    if (comments) updateReview(file, { comments });
    return () => suspendAttachments(file);
  }, [file]);
  if (!file) return null;
  if (!open)
    return (
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <MonitorPlay />
        Review upload
      </Button>
    );
  return (
    <Dialog.Root
      open
      onOpenChange={(next) => {
        if (!next) setConfirmBack(true);
      }}
    >
      <Dialog.Portal>
        <Dialog.Content
          data-slot="dialog-content"
          aria-describedby={undefined}
          className="fixed inset-0 z-50 bg-background outline-none"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          onDragOver={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <Dialog.Title className="sr-only">{file.name}</Dialog.Title>
          <UploadReview
            key={file.name + file.lastModified + file.size}
            file={file}
            projectId={projectId}
            progress={progress}
          />
          <AlertDialog open={confirmBack} onOpenChange={setConfirmBack}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Leave review?</AlertDialogTitle>
                <AlertDialogDescription>
                  Your upload will continue in this tab.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Stay in review</AlertDialogCancel>
                <AlertDialogAction onClick={() => setOpen(false)}>Back to upload</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function UploadReview({
  file,
  progress,
  projectId,
}: {
  projectId?: string;
  file: File;
  progress: number;
}) {
  const review = useSyncExternalStore(
    subscribeReview,
    () => readReview(file),
    () => undefined
  );
  const notes = review?.comments;
  const video = useMemo<VideoData>(
    () => ({
      id: '',
      title: file.name,
      description: null,
      projectId: '',
      project: { name: '', ownerId: '' },
      isAuthenticated: true,
      currentUserId: null,
      currentUserName: null,
      versions: [
        {
          id: '',
          versionNumber: 1,
          versionLabel: null,
          videoId: '',
          originalUrl: '',
          title: file.name,
          thumbnailUrl: null,
          duration: null,
          isActive: true,
          providerId: 'local',
          _count: { comments: notes?.length ?? 0 },
          comments: notes ?? [],
        },
      ],
    }),
    [file, notes]
  );
  const status = review?.saving
    ? notes?.length
      ? 'Saving video and comments…'
      : 'Saving video…'
    : progress >= 100
      ? 'Waiting for upload confirmation…'
      : progress > 0
        ? 'Uploading ' + progress + '%'
        : 'Uploading…';
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      <header className="shrink-0 border-b bg-background">
        <div className="flex min-h-12 items-center gap-2 px-3 py-2 sm:gap-3">
          <Dialog.Close asChild>
            <Button variant="ghost" size="sm" aria-label="Back to upload">
              <ArrowLeft />
              <span className="hidden sm:inline">Back</span>
            </Button>
          </Dialog.Close>
          <span className="min-w-0 flex-1 truncate border-l pl-3 text-sm font-medium">
            {file.name}
          </span>
          <span
            role="status"
            className="flex max-w-[75%] shrink-0 items-center gap-2 text-xs font-semibold tabular-nums sm:text-sm"
          >
            <Loader2 aria-hidden className="size-4 animate-spin shrink-0 text-primary" />
            {status}
          </span>
        </div>
        <div
          role="progressbar"
          aria-label="Upload progress"
          aria-valuenow={progress}
          className="h-1.5 bg-muted"
        >
          <div className="h-full bg-primary" style={{ width: progress + '%' }} />
        </div>
      </header>
      <ReviewPage
        mode="dashboard"
        videoId=""
        projectId={projectId}
        upload={{
          file,
          video,
          saving: !!review?.saving,
        }}
      />
    </div>
  );
}
