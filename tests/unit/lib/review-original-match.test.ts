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

const small = new File([new Uint8Array([1, 2, 3, 4])], 'short.mov');
const head = () => new Response(null, { headers: { 'content-length': '4' } });
it('matches the entire small file across chunks after a range grant expires', async () => {
  const refresh = vi.fn(async () => 'https://cdn.example/new/');
  const chunks = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]));
      controller.enqueue(new Uint8Array([3, 4]));
      controller.close();
    },
  });
  const request = vi
    .fn()
    .mockResolvedValueOnce(head())
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(head())
    .mockResolvedValueOnce(
      new Response(chunks, { status: 206, headers: { 'content-range': 'bytes 0-3/4' } })
    );
  vi.stubGlobal('fetch', request);
  expect(await matchesOriginal(small, url, signal, refresh)).toBe(true);
  expect(refresh).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenNthCalledWith(1, url, expect.objectContaining({ method: 'HEAD' }));
  expect(request).toHaveBeenNthCalledWith(
    4,
    'https://cdn.example/new/original',
    expect.objectContaining({ headers: { Range: 'bytes=0-3' } })
  );
});
it.each([
  ['https://cdn.example/new/', 2],
  ['https://cdn.example/video/', 1],
  [null, 1],
] as const)('never loops on a refused grant refreshed to %s', async (base, count) => {
  const refresh = vi.fn().mockResolvedValueOnce(base).mockResolvedValue(null);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 403 }))
  );
  await expect(matchesOriginal(small, url, signal, refresh)).rejects.toThrow('verify');
  expect(refresh).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledTimes(count);
});
it('requires an original length before reading any sample', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null))
  );
  await expect(matchesOriginal(small, url, signal)).rejects.toThrow('verify');
  expect(fetch).toHaveBeenCalledOnce();
});
it.each([
  { status: 200, headers: {} },
  { status: 206, headers: { 'content-length': '5' } },
  { status: 206, headers: { 'content-range': 'bytes 1-4/5' } },
])(
  'cancels invalid range responses before reading ($status, $headers)',
  async ({ status, headers }) => {
    const response = new Response(new Uint8Array([1, 2, 3, 4]), {
      status,
      headers: new Headers(headers as Record<string, string>),
    });
    const cancel = vi.spyOn(response.body!, 'cancel');
    const read = vi.spyOn(response.body!, 'getReader');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(head()).mockResolvedValueOnce(response));
    await expect(matchesOriginal(small, url, signal)).rejects.toThrow('verify');
    expect(cancel).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  }
);
it.each([3, 5])('rejects a %i-byte response for a four-byte sample', async (length) => {
  const data = new Uint8Array([1, 2, 3, 4, 5]).slice(0, length);
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(new Response(data, { status: 206 }))
  );
  await expect(matchesOriginal(small, url, signal)).rejects.toThrow('verify');
});
