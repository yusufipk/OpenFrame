import { validateAnnotationStrokes } from '@/lib/validation';

export type UploadComment = { content: string; timestamp: number };
export const MAX_UPLOAD_COMMENTS = 100;
export const MAX_UPLOAD_COMMENT_LENGTH = 2000;
// Sanitized strokes contain only numbers, ASCII field names, shapes and hex colors.
export const MAX_UPLOAD_DRAWING_BYTES = 2 * 1024 * 1024;

export function parseUploadComments(value: unknown, authorId: string, projectTags: Set<string>) {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length > MAX_UPLOAD_COMMENTS) return null;
  const data = [];
  let drawingBytes = 0;
  for (const item of value) {
    const strokes =
      item?.annotationData == null ? null : validateAnnotationStrokes(item.annotationData);
    if (
      !item ||
      typeof item.content !== 'string' ||
      (!item.content.trim() && !strokes?.length) ||
      item.content.length > MAX_UPLOAD_COMMENT_LENGTH ||
      item.content.includes('\0') ||
      !Number.isFinite(item.timestamp) ||
      item.timestamp < 0 ||
      item.timestamp >= 86400 ||
      (item.timestampEnd != null &&
        (!Number.isFinite(item.timestampEnd) ||
          item.timestampEnd < item.timestamp ||
          item.timestampEnd >= 86400)) ||
      (item.annotationData != null && !strokes?.length)
    )
      return null;
    const annotationData = strokes ? JSON.stringify(strokes) : null;
    drawingBytes += annotationData?.length ?? 0;
    if (drawingBytes > MAX_UPLOAD_DRAWING_BYTES) return null;
    data.push({
      content: item.content.trim() as string,
      timestamp: item.timestamp as number,
      timestampEnd: (item.timestampEnd ?? null) as number | null,
      annotationData,
      // A tag may have been removed while the file was uploading.
      tagId: projectTags.has(item.tagId) ? (item.tagId as string) : null,
      authorId,
    });
  }
  return data.length ? { comments: { createMany: { data } } } : {};
}
