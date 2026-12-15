'use client';

import { useEffect, useRef } from 'react';

export function LocalUploadPreview({ file }: { file?: File | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!file || !video) return;
    const url = URL.createObjectURL(file);
    video.hidden = true;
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
