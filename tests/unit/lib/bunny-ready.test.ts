import { describe, it, expect, vi, afterEach } from 'vitest';
import { notifyBunnyReady, waitForBunny } from '@/lib/bunny-ready';

describe('Bunny playback notifications', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it('wakes all current viewers of the matching video and ignores past notifications', async () => {
    vi.useFakeTimers();
    const { signal } = new AbortController();
    const viewers = [waitForBunny('one', signal), waitForBunny('one', signal)];
    const other = waitForBunny('two', signal);
    notifyBunnyReady('one');
    expect(await Promise.all(viewers)).toEqual([true, true]);
    const late = waitForBunny('one', signal);
    await vi.advanceTimersByTimeAsync(25000);
    expect(await other).toBe(false);
    expect(await late).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('removes a disconnected viewer immediately', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const viewer = waitForBunny('cut', controller.signal);
    controller.abort();
    expect(await viewer).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(await waitForBunny('cut', controller.signal)).toBe(false);
  });
});
