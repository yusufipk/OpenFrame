import type { DetailedError, HttpRequest, HttpResponse, Upload } from 'tus-js-client';

type UploadOptions = NonNullable<ConstructorParameters<typeof Upload>[1]>;

const REQUEST_IDLE_MS = 60_000;

// A connection can stay open after the last byte without ever returning a
// response. Limit silence, not total request time: a slow chunk can take minutes.
function watchBunnyRequest(request: HttpRequest): void {
  const xhr: XMLHttpRequest = request.getUnderlyingObject();
  const send = request.send.bind(request);
  const abort = request.abort.bind(request);
  // tus awaits the hook before dispatch. An unsent XHR emits no abort event.
  let cancelled = false;
  request.abort = () => {
    cancelled = true;
    return abort();
  };
  request.send = (body) => {
    if (cancelled) return Promise.reject(new Error('Upload cancelled'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sent = 0;
    const controller = new AbortController();
    return new Promise<HttpResponse>((resolve, reject) => {
      function resetTimer() {
        clearTimeout(timer);
        timer = setTimeout(() => {
          // The tus XHR adapter only settles on load or error. Reject explicitly
          // so tus retries with HEAD even when abort emits neither event.
          reject(new Error('Bunny upload request stalled'));
          xhr.abort();
        }, REQUEST_IDLE_MS);
      }
      const { signal } = controller;
      xhr.addEventListener('abort', () => reject(new Error('Upload cancelled')), { signal });
      xhr.upload.addEventListener(
        'progress',
        ({ loaded }) => {
          if (loaded <= sent) return;
          sent = loaded;
          resetTimer();
        },
        { signal }
      );
      resetTimer();
      send(body).then(resolve, reject);
    }).finally(() => {
      clearTimeout(timer);
      controller.abort();
    });
  };
}

/**
 * Retries every failure except a client error, and keeps retrying while the
 * browser reports itself offline.
 *
 * tus-js-client's default gives up the moment `navigator.onLine` is false, so a
 * Wi-Fi blip of a few seconds failed a multi-gigabyte upload outright, with no
 * retry, and the user had to start it again from zero. With the delays below a
 * connection may stay down for about two and a half minutes, and since tus resets
 * its retry counter whenever the offset moves, a flaky line keeps going for as
 * long as it keeps making progress. 409 and 423 stay retryable as in the default:
 * Bunny answers 423 while it is still processing a PATCH that was cut off.
 */
function shouldRetryBunnyRequest(error: DetailedError): boolean {
  const status = error.originalResponse?.getStatus() ?? 0;
  // A PATCH can come back 404 after Bunny already has every byte: when the
  // connection drops after the last chunk is sent, the browser may resend that
  // chunk on its own, and Bunny has finished the upload by then. The retry asks
  // with a HEAD first, which reports the full offset and ends the upload as a
  // success instead of failing a file that is already there.
  if (status === 404 && error.originalRequest?.getMethod() === 'PATCH') return true;
  return status < 400 || status >= 500 || status === 409 || status === 423;
}

/**
 * The TUS settings every browser upload to Bunny Stream shares.
 *
 * 50 MiB chunks keep each request short instead of sending a whole
 * multi-gigabyte file as a single PATCH that runs for many minutes, and they
 * cost no throughput against Bunny. The retry delays are the ones Bunny's own
 * example uses. Fingerprints are not stored because nothing resumes an upload
 * after a reload, and every finished upload would otherwise leave an entry in
 * localStorage.
 */
export const BUNNY_TUS_OPTIONS = {
  endpoint: 'https://video.bunnycdn.com/tusupload',
  chunkSize: 50 * 1024 * 1024,
  retryDelays: [0, 3000, 5000, 10000, 20000, 60000, 60000],
  storeFingerprintForResuming: false,
  onBeforeRequest: watchBunnyRequest,
  onShouldRetry: shouldRetryBunnyRequest,
} satisfies Partial<UploadOptions>;

/**
 * Keeps an upload on the Bunny upload it created, so it can never quietly start
 * over from zero.
 *
 * When a retry asks Bunny how far it got and the answer is anything but 2xx or
 * 423, tus-js-client assumes the upload is gone and, as long as it still has an
 * endpoint, creates a new one and sends the whole file again. Bunny accepts a
 * second upload for the same video, so a passing 5xx near the end of a large file
 * turned into the bar falling from 100% back to 0% with no error. Dropping the
 * endpoint once the upload URL exists turns that answer into an ordinary error:
 * a 5xx is retried against the same upload, and a 4xx is reported instead of
 * silently re-sending gigabytes.
 */
export function pinToCreatedUpload(upload: Upload): void {
  const previous = upload.options.onUploadUrlAvailable;
  upload.options.onUploadUrlAvailable = () => {
    upload.options.endpoint = null;
    previous?.();
  };
}
