export type UploadComment = { content: string; timestamp: number };
export const MAX_UPLOAD_COMMENTS = 100;
export const MAX_UPLOAD_COMMENT_LENGTH = 2000;

export function parseUploadComments(value: unknown, authorId: string) {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length > MAX_UPLOAD_COMMENTS) return null;
  const data = [];
  for (const item of value) {
    if (
      !item ||
      typeof item.content !== 'string' ||
      !item.content.trim() ||
      item.content.length > MAX_UPLOAD_COMMENT_LENGTH ||
      item.content.includes('\0') ||
      !Number.isFinite(item.timestamp) ||
      item.timestamp < 0 ||
      item.timestamp >= 86400
    )
      return null;
    data.push({ content: item.content.trim(), timestamp: item.timestamp, authorId });
  }
  return data.length ? { comments: { createMany: { data } } } : {};
}
