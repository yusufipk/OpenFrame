'use client';

import { localVideoUrl } from '@/lib/client/local-review';
import { useEffect, useRef } from 'react';

export function LocalUploadPreview({ file }: { file?: File | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!file || !video) return;
    video.hidden = true;
    const url = localVideoUrl(file);
    if (!url) return;
    video.src = url;
    return () => {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    };
  }, [file]);
  if (!file) return null;
  return (
    <video
      ref={ref}
      aria-label="Local preview"
      className="w-full max-h-[min(24dvh,14rem)] rounded-md bg-black"
      controls
      playsInline
      preload="metadata"
      onLoadedMetadata={({ currentTarget }) => {
        currentTarget.hidden = !currentTarget.videoWidth;
      }}
      onError={({ currentTarget }) => {
        currentTarget.hidden = true;
      }}
    />
  );
}
