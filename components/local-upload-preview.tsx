'use client';

import { reviewBitrate } from '@/lib/review-copy';
import { localVideoUrl } from '@/lib/client/local-review';
import { useEffect, useSyncExternalStore, useState } from 'react';
import { Film, Check } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { formatTimestamp } from '@/lib/comment-export';
import { MessageSquare, Trash2, Send, MonitorPlay } from 'lucide-react';
import { MAX_UPLOAD_COMMENTS, MAX_UPLOAD_COMMENT_LENGTH } from '@/lib/upload-comments';
import { readReview, updateReview, subscribeReview } from '@/lib/client/upload-review';
import { subscribeCopyOffer, readCopyOffer } from '@/lib/client/review-copy';
import { Button } from '@/components/ui/button';

export function LocalUploadPreview({ file, progress }: { file?: File | null; progress: number }) {
  const [open, setOpen] = useState(true);
  if (!file) return null;
  return (
    <UploadReview
      open={open}
      setOpen={setOpen}
      key={file.name + file.lastModified + file.size}
      file={file}
      progress={progress}
    />
  );
}

function UploadReview({
  file,
  progress,
  open,
  setOpen,
}: {
  file: File;
  progress: number;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const [duration, setDuration] = useState(0);
  const [playable, setPlayable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [unsupported, setUnsupported] = useState<File>();
  const [text, setText] = useState('');
  const [time, setTime] = useState(0);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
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
  const comments = review?.comments ?? [];
  const source = unsupported ? (unsupported === file ? offer?.localCopy : undefined) : file;
  useEffect(() => {
    if (!open || !video || !source) return;
    const url = localVideoUrl(source);
    if (!url) {
      video.dispatchEvent(new Event('error'));
      return;
    }
    video.src = url;
    return () => {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    };
  }, [source, open, file, video]);
  function add() {
    const content = text.trim();
    const timestamp = video?.currentTime || 0;
    if (
      !content ||
      !playable ||
      !video?.videoWidth ||
      readReview(file)?.saving ||
      comments.length >= MAX_UPLOAD_COMMENTS ||
      timestamp >= 86400
    )
      return;
    updateReview(file, { comments: [...comments, { content, timestamp }], time: timestamp });
    setText('');
  }
  return (
    <>
      {!open && (
        <Button type="button" variant="outline" onClick={() => setOpen(true)}>
          <MonitorPlay />
          Review upload
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          aria-describedby={undefined}
          className="max-w-full sm:max-w-[min(96vw,90rem)] max-h-[100dvh] gap-0 p-0 overflow-x-hidden"
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div className="min-w-0 flex items-center gap-3 py-3 pl-4 pr-12 border-b">
            <DialogTitle className="truncate min-w-0 flex-1">{file.name}</DialogTitle>
            <DialogDescription className="text-xs tabular-nums shrink-0">
              {review?.saving
                ? 'Saving video'
                : progress >= 100
                  ? 'Upload complete'
                  : progress > 0
                    ? 'Uploading ' + progress + '%'
                    : 'Uploading'}
            </DialogDescription>
          </div>
          {progress > 0 && (
            <progress
              aria-label="Upload progress"
              max="100"
              value={progress}
              className="w-full h-1 accent-primary"
            />
          )}
          <div className="grid min-w-0 md:grid-cols-[minmax(0,1fr)_minmax(19rem,26%)]">
            <div className="min-w-0 self-stretch flex items-center justify-center bg-black relative">
              <video
                ref={setVideo}
                aria-label="Local preview"
                controls
                playsInline
                preload="metadata"
                className="w-full aspect-video max-h-[72dvh] bg-black"
                onLoadedMetadata={({ currentTarget: v }) => {
                  setDuration(v.duration);
                  setPlayable(Boolean(v.videoWidth));
                  if (!v.videoWidth) {
                    setUnsupported(source);
                    return;
                  }
                  const start = readReview(file)?.time;
                  if (start && start < v.duration) v.currentTime = start;
                }}
                onTimeUpdate={({ currentTarget: v }) => {
                  if (v.readyState) {
                    setTime(v.currentTime);
                    updateReview(file, { time: v.currentTime });
                  }
                }}
                onError={() => {
                  setPlayable(false);
                  if (source) setUnsupported(source);
                }}
              />
              {(!source || unsupported === source) && (
                <div className="absolute inset-0 bg-black grid place-items-center text-sm text-white/80 p-6 text-center">
                  This browser can’t play the original file.
                </div>
              )}
            </div>
            <aside className="flex flex-col min-w-0 md:border-l md:justify-between">
              <div className="flex items-center gap-2 font-medium text-sm p-3 border-b">
                <MessageSquare className="size-4" />
                Comments {comments.length || ''}
              </div>
              <div className="flex-1 overflow-y-auto max-h-[30dvh] md:max-h-[min(34dvh,24rem)] p-3 space-y-2">
                {comments.length === 0 && (
                  <p className="text-muted-foreground">
                    Comments will be posted when the upload finishes.
                  </p>
                )}
                {comments.map((comment, index) => (
                  <div className="flex items-start gap-2" key={index}>
                    <button
                      type="button"
                      className="font-mono text-primary mt-1 hover:underline"
                      onClick={() => {
                        if (video && video.readyState) video.currentTime = comment.timestamp;
                      }}
                    >
                      {formatTimestamp(comment.timestamp)}
                    </button>
                    <p className="flex-1 min-w-0 text-sm whitespace-pre-wrap wrap-anywhere">
                      {comment.content}
                    </p>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={review?.saving}
                      aria-label="Remove comment"
                      onClick={() => {
                        if (!readReview(file)?.saving)
                          updateReview(file, { comments: comments.filter((c) => c !== comment) });
                      }}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                ))}
              </div>
              <div className="p-3 border-t space-y-2">
                <Textarea
                  aria-label="Upload comment"
                  placeholder={
                    comments.length >= MAX_UPLOAD_COMMENTS
                      ? 'Comment limit reached'
                      : 'Add a comment…'
                  }
                  value={text}
                  className="min-h-16 max-h-32 resize-none"
                  maxLength={MAX_UPLOAD_COMMENT_LENGTH}
                  disabled={!playable || review?.saving || comments.length >= MAX_UPLOAD_COMMENTS}
                  onFocus={() => video?.pause()}
                  onChange={(event) => setText(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === 'Enter' &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      add();
                    }
                  }}
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono tabular-nums">{formatTimestamp(time)}</span>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!playable || !text.trim() || review?.saving || time >= 86400}
                    onClick={add}
                  >
                    <Send />
                    Add comment
                  </Button>
                </div>
              </div>
            </aside>
          </div>
          {offer && (offer.status !== 'offer' || !duration || reviewBitrate(duration) > 0) && (
            <div className="flex flex-col gap-2 border-t bg-muted/40 p-3 md:flex-row md:items-center md:justify-between">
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
        </DialogContent>
      </Dialog>
    </>
  );
}
