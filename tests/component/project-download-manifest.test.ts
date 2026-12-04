import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProjectDownloadManifest } from '@/lib/client/project-download';

let clicked: { href: string; download: string }[];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  clicked = [];
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    clicked.push({ href: this.getAttribute('href') ?? '', download: this.download });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('runProjectDownloadManifest with CDN-named files', () => {
  it('hands each file to the browser as a download, without pulling bytes', async () => {
    const files = [
      {
        fileName: '01-Intro-v1.mp4',
        url: '/api/versions/a/download?source=original&name=01-Intro-v1',
        sizeBytes: 10,
        browserNamed: true,
      },
      {
        fileName: '02-Outro-v2.mp4',
        url: '/api/versions/b/download?source=original&name=02-Outro-v2',
        sizeBytes: 20,
        browserNamed: true,
      },
    ];
    const progress: (number | null)[] = [];

    const run = runProjectDownloadManifest(
      { projectName: 'P', files, totalFiles: 2, totalBytes: '30' },
      (p) => progress.push(p.totalBytes)
    );
    await vi.runAllTimersAsync();
    await run;

    expect(fetchMock).not.toHaveBeenCalled();
    // The download attribute makes each click a download from the start: no
    // beforeunload, and the next click does not cancel the previous request.
    expect(clicked).toEqual(files.map((file) => ({ href: file.url, download: file.fileName })));
    // No byte progress is reported for files the browser downloads itself.
    expect(progress).toEqual([null, null]);
  });

  it('spaces CDN-named files more than a second apart to stay under the route rate limit', async () => {
    const file = {
      fileName: 'a.mp4',
      url: '/api/versions/a/download?source=original&name=a',
      sizeBytes: null,
      browserNamed: true,
    };
    const run = runProjectDownloadManifest({
      projectName: 'P',
      files: [file, { ...file, url: `${file.url}2` }],
      totalFiles: 2,
      totalBytes: null,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(clicked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await run;
    expect(clicked).toHaveLength(2);
  });
});
