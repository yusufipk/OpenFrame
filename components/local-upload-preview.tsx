'use client';

import dynamic from 'next/dynamic';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Dialog } from 'radix-ui';
import { ArrowLeft, Check, Film, Loader2, MonitorPlay } from 'lucide-react';
import { toast } from 'sonner';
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
import { subscribeCopyOffer, readCopyOffer } from '@/lib/client/review-copy';
import { beginUnloadGuard } from '@/lib/client/unload-guard';
import { reviewBitrate } from '@/lib/review-copy';
import type { VideoData } from '@/components/video-page/types';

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

export function LocalUploadPreview({ file, progress }: { file?: File | null; progress: number }) {
  const [open, setOpen] = useState(true);
  const [confirmBack, setConfirmBack] = useState(false);
  useEffect(() => (file ? beginUnloadGuard() : undefined), [file]);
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

function UploadReview({ file, progress }: { file: File; progress: number }) {
  const [saving, setSaving] = useState(false);
  const [duration, setDuration] = useState(0);
  const offer = useSyncExternalStore(
    subscribeCopyOffer,
    () => readCopyOffer(file),
    () => undefined
  );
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
          comments: (notes ?? []).map(({ content, timestamp }, index) => ({
            id: String(index),
            content,
            timestamp,
            timestampEnd: null,
            voiceUrl: null,
            voiceDuration: null,
            images: [],
            annotationData: null,
            isResolved: false,
            createdAt: '',
            author: null,
            guestName: 'You',
            canEdit: false,
            canDelete: !review?.saving,
            tag: null,
            replies: [],
          })),
        },
      ],
    }),
    [file, notes, review?.saving]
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
    <div
      className="group/upload flex h-dvh flex-col overflow-hidden bg-background"
      onLoadedMetadataCapture={(event) => {
        if (event.target instanceof HTMLVideoElement) setDuration(event.target.duration);
      }}
    >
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
        {offer &&
          (offer.status !== 'offer' ||
            (!review?.saving &&
              (!Number.isFinite(duration) || !duration || reviewBitrate(duration) > 0))) && (
            <div className="flex flex-col gap-2 border-t bg-muted px-3 py-2 md:flex-row md:items-center md:justify-between cramped:group-has-[textarea:focus]/upload:hidden [:root:fullscreen_&]:hidden">
              <div className="flex items-center gap-2">
                {offer.status === 'done' ? (
                  <Check className="size-4 text-green-500" aria-hidden />
                ) : (
                  <Film className="size-4 text-muted-foreground" aria-hidden />
                )}
                <span role="status" className="min-w-36 flex-1 text-sm">
                  {offer.label}
                </span>
              </div>
              {offer.action && (
                <div className="flex flex-wrap items-center justify-end gap-1">
                  {offer.status === 'offer' && (
                    <Button
                      type="button"
                      size="sm"
                      className="px-2"
                      variant="ghost"
                      disabled={saving}
                      onClick={async () => {
                        setSaving(true);
                        try {
                          const response = await fetch('/api/settings/preferences', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ askForReviewCopy: false }),
                          });
                          if (!response.ok) throw new Error('Preference update failed');
                          offer.dismiss?.();
                          toast.success('Preview prompts off. You can turn them on in Settings.');
                        } catch {
                          toast.error('Could not save your preference.');
                        } finally {
                          setSaving(false);
                        }
                      }}
                    >
                      Don&apos;t ask again
                    </Button>
                  )}
                  <Button
                    disabled={saving}
                    type="button"
                    size="sm"
                    className="px-2"
                    variant={offer.status === 'offer' ? 'default' : 'outline'}
                    onClick={offer.action}
                  >
                    {offer.status === 'offer' ? 'Create & upload' : 'Stop preview'}
                  </Button>
                </div>
              )}
            </div>
          )}
      </header>
      <ReviewPage
        mode="dashboard"
        videoId=""
        upload={{
          file,
          copy: offer?.localCopy,
          video,
          saving: !!review?.saving,
          remove: (id) => {
            const draft = readReview(file);
            if (draft && !draft.saving)
              updateReview(file, { comments: draft.comments.filter((_, i) => i !== Number(id)) });
          },
        }}
      />
    </div>
  );
}
