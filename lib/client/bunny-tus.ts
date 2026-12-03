import type { Upload } from 'tus-js-client';

type UploadOptions = NonNullable<ConstructorParameters<typeof Upload>[1]>;

/**
 * The TUS settings every browser upload to Bunny Stream shares.
 *
 * `chunkSize` is the one that matters. Without it tus-js-client sends the whole
 * file as a single PATCH, and Bunny only resumes from the last chunk it has
 * acknowledged. A dropped connection anywhere in a multi-gigabyte PATCH, even
 * after the browser has handed over every byte and the bar reads 100%, sent the
 * retry back to offset 0 and the upload started over. With 50 MiB chunks a
 * failure costs at most one chunk, and since tus resets its retry counter
 * whenever the offset moves, a flaky line keeps retrying for as long as it keeps
 * making progress.
 *
 * The retry delays are the ones Bunny's own example uses. Fingerprints are not
 * stored because nothing resumes an upload after a reload, and every finished
 * upload would otherwise leave an entry behind in localStorage.
 */
export const BUNNY_TUS_OPTIONS = {
  endpoint: 'https://video.bunnycdn.com/tusupload',
  chunkSize: 50 * 1024 * 1024,
  retryDelays: [0, 3000, 5000, 10000, 20000, 60000, 60000],
  storeFingerprintForResuming: false,
} satisfies Partial<UploadOptions>;
