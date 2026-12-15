import { afterEach, expect, it, vi } from 'vitest';

const add = vi.fn();
const videoEncoder = vi.fn<(codec: string) => Promise<boolean>>(async () => true);
const audioEncoder = vi.fn<(codec: string) => Promise<boolean>>(async () => true);
const canvasOptions = vi.fn();
const options = vi.fn();
const finalize = vi.fn();
const register = vi.fn();
const dispose = vi.fn();
const cancelOutput = vi.fn(async () => {});
const getPacket = vi.fn(async () => ({ timestamp: 1120.96, duration: 0.04 }));
const addAudio = vi.fn();
const getAudio = vi.fn<() => object | null>(() => null);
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
    constructor(_: unknown, config: unknown) {
      canvasOptions(config);
    }
    add = add;
  },
  EncodedPacketSink: class {
    getPacket = getPacket;
    async *packets() {
      yield { timestamp: 0 };
      yield { timestamp: 1144 };
    }
  },
  EncodedAudioPacketSource: class {
    add = addAudio;
  },
  Input: class {
    getPrimaryVideoTrack() {
      return video;
    }
    getPrimaryAudioTrack() {
      return getAudio();
    }
    getDurationFromMetadata() {
      return 1145;
    }
    dispose = dispose;
  },
  BlobSource: class {},
  canEncodeVideo: videoEncoder,
  canEncodeAudio: audioEncoder,
  Mp4OutputFormat: class {},
  AppendOnlyStreamTarget: class {
    constructor(readonly stream: WritableStream) {}
  },
  Output: class {
    addVideoTrack() {}
    async start() {}
    addAudioTrack() {}
    async finalize() {
      finalize();
      await this.options.target.stream.getWriter().write(new Uint8Array([4, 5, 6]));
    }
    cancel = cancelOutput;
    constructor(readonly options: { target: { stream: WritableStream } }) {}
  },
  Conversion: {
    init: async (config: { output: { options: { target: { stream: WritableStream } } } }) => {
      options(config);
      const { output } = config;
      return {
        state: 'executing',
        isValid: true,
        utilizedTracks: [video, getAudio()],
        cancel,
        onProgress: (fraction: number) => void fraction,
        async execute() {
          vi.advanceTimersByTime(21000);
          this.onProgress(0.003);
          await output.options.target.stream.getWriter().write(new Uint8Array([1, 2, 3]));
          this.onProgress(1);
        },
      };
    },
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
  getAudio.mockReset();
  videoEncoder.mockReset();
  audioEncoder.mockReset();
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
  expect(cancelOutput).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledBefore(register);
  expect(scope.postMessage.mock.calls.filter(([m]) => m.software)).toHaveLength(1);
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

it.each([0.04, NaN, Infinity])(
  'ends the video at the last sample with duration %s and drains trailing audio',
  async (duration) => {
    getPacket.mockResolvedValueOnce({ timestamp: 1120.96, duration });
    getAudio.mockReturnValue({
      getCodec: async () => 'aac',
      computePacketStats: async () => ({ averageBitrate: 128000 }),
      getDecoderConfig: async () => ({ codec: 'aac' }),
    });
    const { scope, send } = await nativeJob();
    send(1120960000);
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({ nextFrame: true }));
    scope.onmessage({ data: { end: true } });
    await vi.waitFor(() =>
      expect(scope.postMessage).toHaveBeenCalledWith({ blob: expect.any(Blob) })
    );
    const blob = scope.postMessage.mock.calls.find(([message]) => message.blob)![0].blob;
    expect(blob.type).toBe('video/mp4');
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([4, 5, 6]);
    expect(scope.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ failed: true }));
    expect(getPacket).toHaveBeenCalledWith(Infinity, { metadataOnly: true });
    expect(addAudio.mock.calls.map(([packet]) => packet.timestamp)).toEqual([0, 1144]);
    expect(finalize).toHaveBeenCalledOnce();
    expect(add.mock.calls[1][0]).toBe(1120.96);
    expect(add.mock.calls[1][1]).toBeCloseTo(Number.isFinite(duration) ? duration : 1 / 30, 5);
    expect(register).not.toHaveBeenCalled();
  }
);

it('retries if the final still was skipped just after the preceding frame', async () => {
  getPacket.mockResolvedValueOnce({ timestamp: 1120.96, duration: 10 });
  const { scope, send } = await nativeJob();
  send(1120920000);
  await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({ nextFrame: true }));
  scope.onmessage({ data: { end: true } });
  await vi.waitFor(() =>
    expect(scope.postMessage).toHaveBeenCalledWith({ blob: expect.any(Blob) })
  );
  expect(register).toHaveBeenCalledOnce();
  expect(finalize).not.toHaveBeenCalled();
});

it('uses VP9 with copied AAC on the native HEVC path when AVC cannot encode', async () => {
  videoEncoder.mockImplementation(async (codec) => codec === 'vp9');
  audioEncoder.mockResolvedValue(false);
  getAudio.mockReturnValue({
    getCodec: async () => 'aac',
    computePacketStats: async () => ({ averageBitrate: 128000 }),
    getDecoderConfig: async () => ({ codec: 'aac' }),
  });
  const { scope, send } = await nativeJob();
  expect(canvasOptions).toHaveBeenCalledWith(expect.objectContaining({ codec: 'vp9' }));
  expect(videoEncoder).toHaveBeenCalledWith('avc', { width: 1280, height: 720, bitrate: 2400000 });
  expect(audioEncoder).not.toHaveBeenCalled();
  send(1120960000);
  await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({ nextFrame: true }));
  scope.onmessage({ data: { end: true } });
  await vi.waitFor(() =>
    expect(scope.postMessage).toHaveBeenCalledWith({ blob: expect.any(Blob) })
  );
  expect(addAudio).toHaveBeenCalledTimes(2);
});

it('keeps sound with Opus and uses VP9 when both preferred encoders are missing', async () => {
  vi.resetModules();
  vi.useFakeTimers();
  videoEncoder.mockImplementation(async (codec) => codec === 'vp9');
  audioEncoder.mockImplementation(async (codec) => codec === 'opus');
  getAudio.mockReturnValue({ getCodec: async () => 'pcm-s16' });
  const scope = { postMessage: vi.fn(), onmessage: vi.fn() };
  vi.stubGlobal('self', scope);
  await import('@/lib/client/review-copy.worker');
  scope.onmessage({ data: new File(['movie'], 'movie.mov') });
  await vi.waitFor(() =>
    expect(scope.postMessage).toHaveBeenCalledWith({ blob: expect.any(Blob) })
  );
  expect(options).toHaveBeenCalledWith(
    expect.objectContaining({
      video: expect.objectContaining({ codec: 'vp9' }),
      audio: expect.objectContaining({ codec: 'opus', bitrate: 128000 }),
    })
  );
});
