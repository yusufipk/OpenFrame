import {
  ALL_FORMATS,
  AppendOnlyStreamTarget,
  BlobSource,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import { REVIEW_MAX_BYTES } from '@/lib/review-copy';

// BlobSource reads ranges on demand. Fragmented MP4 lets the browser store
// completed fragments as Blobs without allocating a full-size output buffer.
async function convert(file: File) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const [video, audio] = await Promise.all([
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack(),
    ]);
    if (!video) throw new Error('No input video');
    if ((await video.getCodec()) === 'hevc' && !(await video.canDecode())) {
      // Only load a software decoder after opt-in, in the isolated worker.
      const { registerHevcDecoder } = await import('@hevcjs/mediabunny-plugin');
      await registerHevcDecoder({ force: true });
    }
    if (!(await video.canDecode())) throw new Error('Unsupported input video');
    const [width, height] = await Promise.all([video.getDisplayWidth(), video.getDisplayHeight()]);
    const scale = Math.min(1, 1280 / Math.max(width, height), 720 / Math.min(width, height));
    const parts: Blob[] = [];
    let bytes = 0;
    const target = new AppendOnlyStreamTarget(
      new WritableStream<Uint8Array>({
        write(data) {
          bytes += data.byteLength;
          if (bytes > REVIEW_MAX_BYTES) throw new Error('Preview exceeds size limit');
          parts.push(new Blob([data.slice()]));
        },
      })
    );
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }), target });
    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      tags: {},
      showWarnings: false,
      video: {
        codec: 'avc',
        width: Math.max(2, Math.round((width * scale) / 2) * 2),
        height: Math.max(2, Math.round((height * scale) / 2) * 2),
        fit: 'contain',
        bitrate: 2_400_000,
        keyFrameInterval: 2,
        forceTranscode: true,
        hardwareAcceleration: 'no-preference',
      },
      audio: { codec: 'aac' },
    });
    if (
      !conversion.isValid ||
      !conversion.utilizedTracks.includes(video) ||
      (audio && !conversion.utilizedTracks.includes(audio))
    )
      throw new Error('Missing preview track');
    let previous = -1;
    let tooSlow = false;
    const start = performance.now();
    conversion.onProgress = (progress) => {
      const elapsed = (performance.now() - start) / 1000;
      if (
        elapsed >= 20 &&
        progress > 0 &&
        elapsed / progress > 30 * 60 &&
        conversion.state === 'executing'
      ) {
        tooSlow = true;
        void conversion.cancel();
        return;
      }
      const percent = Math.floor(progress * 100);
      if (percent !== previous) {
        previous = percent;
        self.postMessage({ percent });
      }
    };
    await conversion.execute();
    if (tooSlow || !bytes) throw new Error('Incomplete preview');
    self.postMessage({ blob: new Blob(parts, { type: 'video/mp4' }) });
  } finally {
    input.dispose();
  }
}

self.onmessage = ({ data }: MessageEvent<File>) => {
  void convert(data).catch(() => self.postMessage({ failed: true }));
};
