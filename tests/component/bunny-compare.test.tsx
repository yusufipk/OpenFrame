import { act, render } from '@testing-library/react';
import { it, expect, vi, onTestFinished } from 'vitest';
import CompareVersionsPageClient from '@/app/(dashboard)/projects/[projectId]/videos/[videoId]/compare/compare-versions-page-client';

vi.mock('next/navigation', () => {
  const params = new URLSearchParams();
  return { useSearchParams: () => params };
});

it('refreshes only the failed native comparison panel and retries with its new grant', async () => {
  vi.useFakeTimers();
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  let calls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/versions/v1/playback')
        return Response.json({ data: { baseUrl: 'https://cdn.test/first-' + ++calls + '/' } });
      if (url === '/api/versions/v2/playback')
        return Response.json({ data: { baseUrl: 'https://cdn.test/second/' } });
      if (url.endsWith('/comments')) return Response.json({ data: [] });
      return Response.json({
        data: {
          title: 'Review',
          versions: [1, 2].map((i) => ({
            id: 'v' + i,
            versionNumber: i,
            videoId: 'clip' + i,
            providerId: 'bunny',
            _count: { comments: 0 },
          })),
        },
      });
    })
  );
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const { container } = render(<CompareVersionsPageClient projectId="project" videoId="cut" />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  const [first, second] = container.querySelectorAll('video');
  expect(first.src).toBe('https://cdn.test/first-1/playlist.m3u8');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(61000);
    first.dispatchEvent(new Event('error'));
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(first.src).toContain('https://cdn.test/first-2/playlist.m3u8?retry=');
  expect(second.src).toBe('https://cdn.test/second/playlist.m3u8');
});
