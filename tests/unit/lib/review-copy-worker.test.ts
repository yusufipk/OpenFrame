import { expect, it, vi } from 'vitest';

const video = {
  getCodec: async () => 'avc',
  canDecode: async () => true,
  getDisplayWidth: async () => 3840,
  getDisplayHeight: async () => 2160,
};
const cancel = vi.fn();
vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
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
