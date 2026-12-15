import { afterEach, expect, it, vi } from 'vitest';

const add = vi.fn();
const finalize = vi.fn();
const register = vi.fn();
vi.mock('@hevcjs/mediabunny-plugin', () => ({ registerHevcDecoder: () => register() }));
const video = {
  getCodec: async () => 'avc',
  canDecode: async () => true,
  getDisplayWidth: async () => 3840,
  getDisplayHeight: async () => 2160,
};
const cancel = vi.fn();
vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  CanvasSource: class {
    add = add;
  },
  EncodedPacketSink: class {
    getPacket = async () => ({ timestamp: 1120.96, duration: 0.04 });
  },
  EncodedAudioPacketSource: class {},
  Input: class {
    getPrimaryVideoTrack() {
      return video;
    }
    getPrimaryAudioTrack() {
      return null;
    }
    getDurationFromMetadata() {
      return 1145;
    }
    dispose() {}
  },
  BlobSource: class {},
  canEncodeVideo: async () => true,
  Mp4OutputFormat: class {},
  AppendOnlyStreamTarget: class {
    constructor(readonly stream: WritableStream) {}
  },
  Output: class {
    addVideoTrack() {}
    async start() {}
    finalize = finalize;
    cancel = async () => {};
    constructor(readonly options: { target: { stream: WritableStream } }) {}
  },
  Conversion: {
    init: async ({ output }: { output: { options: { target: { stream: WritableStream } } } }) => ({
      state: 'executing',
      isValid: true,
      utilizedTracks: [video],
      cancel,
      onProgress: (fraction: number) => void fraction,
      async execute() {
        vi.advanceTimersByTime(21000);
        this.onProgress(0.003);
        await output.options.target.stream.getWriter().write(new Uint8Array([1, 2, 3]));
        this.onProgress(1);
      },
    }),
  },
}));
it('the encoder does not cancel a long conversion based on its first 20 seconds', async () => {
  vi.useFakeTimers();
  try {
    const scope = { postMessage: vi.fn(), onmessage: vi.fn() };
    vi.stubGlobal('self', scope);
    await import('@/lib/client/review-copy.worker');
    scope.onmessage({ data: new File(['sample'], 'movie.mp4') });
    await vi.waitFor(() =>
      expect(scope.postMessage).toHaveBeenCalledWith({ blob: expect.any(Blob) })
    );
    expect(cancel).not.toHaveBeenCalled();
    expect(scope.postMessage).toHaveBeenCalledWith({ percent: 0.3 });
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function nativeJob() {
  vi.resetModules();
  vi.useFakeTimers();
  vi.spyOn(video, 'getCodec').mockResolvedValue('hevc');
  vi.spyOn(video, 'canDecode').mockImplementation(async () => register.mock.calls.length > 0);
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return { drawImage: vi.fn() };
      }
    }
  );
  const scope = { postMessage: vi.fn(), onmessage: vi.fn() };
  vi.stubGlobal('self', scope);
  await import('@/lib/client/review-copy.worker');
  scope.onmessage({ data: new File(['movie'], 'movie.mov') });
  await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({ readFrames: true }));
  const send = (timestamp: number) =>
    scope.onmessage({ data: { frame: { timestamp, close: vi.fn() } } });
  send(0);
  await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({ nextFrame: true }));
  scope.postMessage.mockClear();
  return { scope, send };
}

it('restarts a truncated native capture instead of stretching the last frame to the end', async () => {
  const { scope } = await nativeJob();
  scope.onmessage({ data: { end: true } });
  await vi.waitFor(() =>
    expect(scope.postMessage).toHaveBeenCalledWith({ blob: expect.any(Blob) })
  );
  expect(register).toHaveBeenCalledOnce();
  expect(finalize).not.toHaveBeenCalled();
  expect(add).not.toHaveBeenCalled();
});

it.each([
  ['Preview exceeds size limit', 'size'],
  ['Unsupported output codec', 'codec'],
])('does not decode the whole film twice on %s', async (message, code) => {
  const { scope, send } = await nativeJob();
  add.mockRejectedValueOnce(new Error(message));
  send(40000);
  await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({ failed: true, code }));
  expect(scope.postMessage).not.toHaveBeenCalledWith({ software: true });
  expect(register).not.toHaveBeenCalled();
});

it('ends the video at its last sample even if the container is longer', async () => {
  const { scope, send } = await nativeJob();
  send(1120960000);
  await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({ nextFrame: true }));
  scope.onmessage({ data: { end: true } });
  await vi.waitFor(() => expect(finalize).toHaveBeenCalledOnce());
  expect(add.mock.calls[1][0]).toBe(1120.96);
  expect(add.mock.calls[1][1]).toBeCloseTo(0.04);
  expect(register).not.toHaveBeenCalled();
});
