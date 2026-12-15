import {
  ALL_FORMATS,
  AppendOnlyStreamTarget,
  BlobSource,
  Conversion,
  canEncodeAudio,
  canEncodeVideo,
  Input,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import { encodeReviewFrames, NativePlaybackError } from './review-native-encoder';
import { REVIEW_MAX_BYTES, reviewBitrate } from '@/lib/review-copy';

// BlobSource reads ranges on demand. Fragmented MP4 lets the browser store
// completed fragments as Blobs without allocating a full-size output buffer.
async function convert(file: File, software = false): Promise<void> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const [video, audio] = await Promise.all([
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack(),
    ]);
    if (!video) throw new Error('No input video');
    const seconds = (await input.getDurationFromMetadata()) || (await input.computeDuration());
    const copyAudio = audio && (await audio.getCodec()) === 'aac';
    const audioBits =
      copyAudio && audio
        ? (await audio.computePacketStats(128)).averageBitrate
        : audio
          ? 128000
          : 0;
    const bitrate = reviewBitrate(seconds, Number.isFinite(audioBits) ? audioBits : 192000);
    if (!bitrate) throw new Error('Preview duration exceeds size budget');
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
    const size = {
      width: Math.max(2, Math.round((width * scale) / 2) * 2),
      height: Math.max(2, Math.round((height * scale) / 2) * 2),
      bitrate,
    };
    // Test the actual output configuration. Some browsers decode AVC but only encode VP9.
    let codec: 'avc' | 'vp9' = 'avc';
    if (!(await canEncodeVideo(codec, size))) {
      if (!(await canEncodeVideo('vp9', size))) throw new Error('No video encoder');
      codec = 'vp9';
    }
    let audioCodec: 'aac' | 'opus' = 'aac';
    if (audio && !copyAudio && !(await canEncodeAudio('aac', { bitrate: 128000 }))) {
      if (!(await canEncodeAudio('opus', { bitrate: 128000 }))) throw new Error('No audio encoder');
      audioCodec = 'opus';
    }
    let previous = -1;
    function progress(fraction: number) {
      const percent = Math.min(100, Math.floor(fraction * 1000) / 10);
      if (percent !== previous) {
        previous = percent;
        self.postMessage({ percent });
      }
    }
    const finish = () => {
      if (!bytes) throw new Error('Incomplete preview');
      self.postMessage({ blob: new Blob(parts, { type: 'video/mp4' }) });
    };
    const needsHevcDecoder = (await video.getCodec()) === 'hevc' && !(await video.canDecode());
    if (!software && needsHevcDecoder && (!audio || copyAudio)) {
      try {
        if (await encodeReviewFrames(output, video, audio, { ...size, codec }, seconds, progress)) {
          finish();
          return;
        }
      } catch (error) {
        // A partial MP4 cannot be reused. Restart once with a clean muxer.
        await output.cancel().catch(() => {});
        if (!(error instanceof NativePlaybackError)) throw error;
        parts.length = 0;
        return convert(file, true);
      }
    }
    if (needsHevcDecoder) {
      self.postMessage({ software: true });
      // Only load a software decoder after opt-in, in the isolated worker.
      const { registerHevcDecoder } = await import('@hevcjs/mediabunny-plugin');
      await registerHevcDecoder({ force: true });
    }
    if (!(await video.canDecode())) throw new Error('Unsupported input video');
    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      tags: {},
      showWarnings: false,
      video: {
        codec,
        ...size,
        fit: 'contain',
        keyFrameInterval: 2,
        forceTranscode: true,
        hardwareAcceleration: 'no-preference',
      },
      audio: {
        codec: audioCodec,
        ...(copyAudio ? {} : { bitrate: 128000, numberOfChannels: 2, sampleRate: 48000 }),
      },
    });
    if (
      !conversion.isValid ||
      !conversion.utilizedTracks.includes(video) ||
      (audio && !conversion.utilizedTracks.includes(audio))
    )
      throw new Error('Missing preview track');
    conversion.onProgress = progress;
    await conversion.execute();
    finish();
  } finally {
    input.dispose();
  }
}

self.onmessage = ({ data }: MessageEvent<File>) => {
  void convert(data).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : '';
    const code =
      reason === 'No video encoder'
        ? 'video-encoder'
        : reason === 'No audio encoder'
          ? 'audio-encoder'
          : reason === 'Unsupported input video' || reason === 'No input video'
            ? 'input'
            : reason === 'Missing preview track'
              ? 'track'
              : reason.includes('size')
                ? 'size'
                : reason.includes('codec') ||
                    reason.includes('track') ||
                    reason.includes('Unsupported')
                  ? 'codec'
                  : reason.includes('frames')
                    ? 'frames'
                    : 'conversion';
    self.postMessage({ failed: true, code });
  });
};
