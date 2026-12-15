import { afterEach, expect, it, vi } from 'vitest';
import { matchesOriginal } from '@/lib/client/review-reload';
const url = 'https://cdn.example/video/original';
const file = new File([new Uint8Array(65536)], 'clip.mp4');
const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());
it('refreshes a refused grant once and checks all three ranges without credentials', async () => {
  const refresh = vi.fn(async () => 'https://cdn.example/new/');
  const ranges: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (target: string, options: RequestInit) => {
      if (target === url) return new Response(null, { status: 403 });
      expect(target).toBe('https://cdn.example/new/original');
      expect(options).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
      if (options.method === 'HEAD')
        return new Response(null, { headers: { 'content-length': '65536' } });
      const range = new Headers(options.headers).get('Range')!;
      ranges.push(range);
      const data = new Uint8Array(16384);
      if (range === 'bytes=24576-40959') data[11000] = 1;
      return new Response(data, { status: 206 });
    })
  );
  expect(await matchesOriginal(file, url, signal, refresh)).toBe(false);
  expect(refresh).toHaveBeenCalledOnce();
  expect(ranges).toEqual(['bytes=0-16383', 'bytes=24576-40959', 'bytes=49152-65535']);
});
it('stops on a wrong size before reading the body', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { headers: { 'content-length': '10' } }))
  );
  expect(await matchesOriginal(file, url, signal)).toBe(false);
  expect(fetch).toHaveBeenCalledOnce();
});
it('distinguishes a server ignoring ranges from an actual mismatch', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { headers: { 'content-length': '65536' } }))
  );
  await expect(matchesOriginal(file, url, signal)).rejects.toThrow('verify');
});
