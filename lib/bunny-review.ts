import { spawn } from 'node:child_process';
import { chown, mkdtemp, readFile, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { NextResponse } from 'next/server';
import { apiErrors, successResponse, withCacheControl } from '@/lib/api-response';
import { isBunnyVideoId, signBunnyVideoFileUrl } from '@/lib/bunny-cdn-token';

// A disposable cache for a single application instance. A restart or a full
// queue costs a preview, never the upload or the normal Bunny playback path.
const minute = 60_000;
const maxJobs = 4;
const maxInput = 32 * 1024 ** 3;
const mediaFile = /^part\d{1,5}\.ts$/;
type Job = {
  id: string;
  size: number;
  controller: AbortController;
  directory?: string;
  timer?: ReturnType<typeof setTimeout>;
  ready: boolean;
  probe?: ReturnType<typeof setInterval>;
};

type Queue = {
  attempts: Map<string, number>;
  jobs: Map<string, Job>;
  waiting: Job[];
  busy: boolean;
};
const shared = globalThis as typeof globalThis & { bunnyReviews?: Queue };
const queue = (shared.bunnyReviews ??= {
  attempts: new Map<string, number>(),
  jobs: new Map<string, Job>(),
  waiting: [] as Job[],
  busy: false,
});

function expire(job: Job, ms: number) {
  clearInterval(job.probe);
  clearTimeout(job.timer);
  job.timer = setTimeout(() => {
    job.controller.abort();
    queue.jobs.delete(job.id);
    if (job.directory)
      void rm(job.directory, { recursive: true, force: true }).catch(() => {
        console.warn('Failed to remove review preview');
      });
  }, ms);
  job.timer.unref();
}

// The notification is a hint. Check the signed CDN response before stopping
// work, since the manifest can lag the event or be missing at one edge.
export function notifyBunnyReady(id: string) {
  const job = queue.jobs.get(id);
  if (job && !job.ready) {
    job.ready = true;
    void checkPlaylist(job);
  }
}

async function checkPlaylist(job: Job) {
  const url = signBunnyVideoFileUrl(job.id, 'playlist.m3u8');
  if (!url || job.controller.signal.aborted) return;
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok && !job.controller.signal.aborted) {
      job.ready = true;
      job.controller.abort();
      // Give existing viewers time to switch before retiring their segments.
      expire(job, 2 * minute);
    }
  } catch {
    // The next probe or the hard expiry still bounds the job.
  }
}

export function queueBunnyReview(id: string, bytes: bigint) {
  if (
    process.env.OPENFRAME_BUNNY_PREVIEWS !== 'true' ||
    !isBunnyVideoId(id) ||
    bytes <= BigInt(100 * 1024 ** 2) ||
    bytes > BigInt(maxInput) ||
    queue.jobs.has(id) ||
    (queue.attempts.get(id) ?? 0) > Date.now() ||
    queue.jobs.size >= maxJobs
  )
    return;
  for (const [key, until] of queue.attempts) {
    if (until <= Date.now()) queue.attempts.delete(key);
  }
  if (queue.attempts.size >= 1000) return;
  queue.attempts.set(id, Date.now() + 360 * minute);
  const job: Job = { id, size: Number(bytes), controller: new AbortController(), ready: false };
  queue.jobs.set(id, job);
  expire(job, 120 * minute);
  queue.waiting.push(job);
  void drain();
}

async function drain() {
  if (queue.busy) return;
  queue.busy = true;
  try {
    while (queue.waiting.length) {
      const job = queue.waiting.shift()!;
      const { signal } = job.controller;
      if (signal.aborted) continue;
      job.probe = setInterval(() => void checkPlaylist(job), 30_000);
      job.probe.unref();
      try {
        await checkPlaylist(job);
        if (!signal.aborted) await encode(job);
      } catch {
        if (!signal.aborted) {
          // Exceptions from fetch can contain a signed URL.
          console.warn('Review preview unavailable, waiting for Bunny');
          expire(job, 0);
        }
      }
    }
  } finally {
    queue.busy = false;
  }
}

async function original(job: Job, signal: AbortSignal) {
  const url = signBunnyVideoFileUrl(job.id, 'original', { ttlSeconds: 3600 });
  if (!url) throw new Error('No source');
  for (const wait of [0, 3000, 10000, 30000]) {
    if (wait) await delay(wait, undefined, { signal });
    const response = await fetch(url, { signal, redirect: 'error', cache: 'no-store' });
    if (
      response.status === 200 &&
      response.body &&
      Number(response.headers.get('content-length')) === job.size
    ) {
      return response.body;
    }
    await response.body?.cancel();
    if (![403, 404, 423, 503].includes(response.status)) break;
  }
  throw new Error('Source unavailable');
}

async function encode(job: Job) {
  const disk = await statfs('/var/tmp');
  if (disk.bavail * disk.bsize < 4 * 1024 ** 3) throw new Error('Insufficient scratch space');
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(60 * minute)]);
  const dir = await mkdtemp('/var/tmp/openframe-review-');
  job.directory = dir;
  const root = process.getuid?.() === 0;
  if (root) await chown(dir, 65534, 65534);
  const body = await original(job, signal);
  // Only the parent handles the signed request. The decoder gets a sequential
  // pipe, no inherited credentials and no file or network input protocols.
  // Non-streamable sources (e.g. a trailing MOV index) wait for Bunny.
  const child = spawn(
    '/usr/bin/nice',
    [
      '-n',
      '10',
      '/usr/bin/ionice',
      '-c',
      '3',
      '/usr/bin/prlimit',
      '--as=2147483648',
      '--cpu=7200',
      '--fsize=16777216',
      '--',
      '/usr/bin/ffmpeg',
      '-nostdin',
      '-loglevel',
      'error',
      '-max_alloc',
      '268435456',
      '-protocol_whitelist',
      'pipe',
      '-format_whitelist',
      'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg',
      '-threads',
      '2',
      '-filter_threads',
      '1',
      '-i',
      'pipe:0',
      '-map',
      '0:V:0',
      '-map',
      '0:a:0?',
      '-map_metadata',
      '-1',
      '-t',
      '5400',
      '-vf',
      "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,format=yuv420p",
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-preset',
      'ultrafast',
      '-crf',
      '23',
      '-maxrate',
      '2600k',
      '-bufsize',
      '5200k',
      '-force_key_frames',
      'expr:gte(t,n_forced*4)',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-b:a',
      '128k',
      '-f',
      'hls',
      '-hls_time',
      '4',
      '-hls_playlist_type',
      'event',
      '-hls_flags',
      'temp_file+independent_segments',
      '-hls_segment_filename',
      'part%d.ts',
      'index.m3u8',
    ],
    {
      signal,
      killSignal: 'SIGKILL',
      cwd: dir,
      env: { PATH: '/usr/bin:/bin', NODE_ENV: 'production' },
      stdio: ['pipe', 'ignore', 'ignore'],
      ...(root ? { uid: 65534, gid: 65534 } : {}),
    }
  );
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error('Preview encode failed'))
    );
  });
  try {
    await Promise.all([
      exited,
      pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream), child.stdin, {
        signal,
      }),
    ]);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

export async function reviewResponse(id: string, file: string) {
  const job = queue.jobs.get(id);
  const dir = job?.directory;
  const playlist = file === 'index.m3u8';
  if (file === 'status') {
    const available =
      dir &&
      (await readFile(join(dir, 'index.m3u8'), 'utf8')
        .then((s) => s.includes('#EXTINF:'))
        .catch(() => false));
    return withCacheControl(
      successResponse({ available: Boolean(available), ready: job?.ready ?? false }),
      'private, no-store'
    );
  }
  if (!dir || (!playlist && !mediaFile.test(file))) return apiErrors.notFound('Preview');
  try {
    const data = await readFile(join(dir, file));
    // Keep all segment requests on the same access-checked playback route.
    const body = playlist
      ? data.toString().replace(/^part\d+\.ts$/gm, '?preview=$&')
      : new Uint8Array(data);
    return new NextResponse(body, {
      headers: {
        'Content-Type': playlist ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return apiErrors.notFound('Preview');
  }
}
