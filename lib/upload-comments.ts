import { validateAnnotationStrokes } from '@/lib/validation';

export type UploadComment = { content: string; timestamp: number };
export const MAX_UPLOAD_COMMENTS = 100;
export const MAX_UPLOAD_COMMENT_LENGTH = 2000;

export function parseUploadComments(value: unknown, authorId: string, projectTags: Set<string>) {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length > MAX_UPLOAD_COMMENTS) return null;
  const data = [];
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
    data.push({
      content: item.content.trim() as string,
      timestamp: item.timestamp as number,
      timestampEnd: (item.timestampEnd ?? null) as number | null,
      annotationData: strokes ? JSON.stringify(strokes) : null,
      // A tag may have been removed while the file was uploading.
      tagId: projectTags.has(item.tagId) ? (item.tagId as string) : null,
      authorId,
    });
  }
  return data.length ? { comments: { createMany: { data } } } : {};
}
