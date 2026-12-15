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
  it('keeps existing groups usable at capacity and reclaims their slots', async () => {
    vi.useFakeTimers();
    const controllers = Array.from({ length: 512 }, () => new AbortController());
    const pending = controllers.map((ctrl, i) => waitForBunny(String(i), ctrl.signal));
    expect(await waitForBunny('overflow', controllers[0].signal)).toBe(false);
    const extra = waitForBunny('0', controllers[0].signal);
    notifyBunnyReady('0');
    expect(await extra).toBe(true);
    const fresh = waitForBunny('new', controllers[0].signal);
    notifyBunnyReady('new');
    expect(await fresh).toBe(true);
    controllers.forEach((ctrl) => ctrl.abort());
    await Promise.all(pending);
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
