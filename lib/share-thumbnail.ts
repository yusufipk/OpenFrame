import sharp from 'sharp';
import { ContentError } from '@/lib/content-mutations';
import { detectImageMime } from '@/lib/image-upload-validation';

const MAX_BYTES = 5 * 1024 * 1024;

export async function readShareThumbnail(request: Request, type: string) {
  const reader = request.body?.getReader();
  if (!reader) throw new ContentError(400, 'Choose an image to upload.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new ContentError(413, 'Choose an image up to 5 MB.');
    }
    chunks.push(value);
  }

  const input = Buffer.concat(chunks);
  if (
    !['image/jpeg', 'image/png', 'image/webp'].includes(type) ||
    detectImageMime(input) !== type
  ) {
    throw new ContentError(400, 'Choose a JPEG, PNG or WebP image.');
  }
  try {
    const image = sharp(input, { limitInputPixels: 20_000_000, failOn: 'error' });
    const metadata = await image.metadata();
    if ((metadata.pages ?? 1) > 1) throw new ContentError(400, 'Choose a still image.');
    // Keep one bounded, metadata-free rendition per link, never the original upload.
    const jpeg = await image
      .rotate()
      .resize(1200, 675, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82 })
      .toBuffer();
    if (jpeg.length > 512 * 1024) throw new ContentError(400, 'Choose a smaller image.');
    return new Uint8Array(jpeg);
  } catch (error) {
    if (error instanceof ContentError) throw error;
    throw new ContentError(400, 'Choose a valid image up to 20 megapixels.');
  }
}
