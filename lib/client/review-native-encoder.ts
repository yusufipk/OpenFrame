import {
  CanvasSource,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  type InputAudioTrack,
  type Output,
} from 'mediabunny';

// The element owns the clock. Only accept a complete timeline, using media
// timestamps rather than arrival time (which includes decode and IPC delay).
export async function encodeReviewFrames(
  output: Output,
  audio: InputAudioTrack | null,
  size: { width: number; height: number; bitrate: number },
  seconds: number,
  progress: (value: number) => void
) {
  const canvas = new OffscreenCanvas(size.width, size.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const videoSource = new CanvasSource(canvas, {
    codec: 'avc',
    bitrate: size.bitrate,
    keyFrameInterval: 2,
  });
  const audioSource = audio ? new EncodedAudioPacketSource('aac') : null;
  const packets = audio ? new EncodedPacketSink(audio).packets() : null;
  const decoderConfig = await audio?.getDecoderConfig();
  if (audio && !decoderConfig) return false;
  let packet = await packets?.next();
  let first = true;
  let previous = -1;
  async function writeUntil(time: number) {
    if (previous < 0 || time <= previous) return;
    // Media timestamps can be sparse for stills and variable-rate footage.
    await videoSource.add(previous, time - previous);
    while (
      packets &&
      packet &&
      !packet.done &&
      audioSource &&
      decoderConfig &&
      packet.value.timestamp < time
    ) {
      if (packet.value.timestamp >= 0) {
        await audioSource.add(packet.value, first ? { decoderConfig } : undefined);
        first = false;
      }
      packet = await packets.next();
    }
    progress(time / seconds);
  }
  return new Promise<boolean>((resolve, reject) => {
    async function receive({ data }: MessageEvent) {
      const frame: VideoFrame | undefined = data.frame;
      try {
        if (data.fallback && previous < 0) {
          resolve(false);
          return;
        }
        if (data.end && previous >= 0) {
          await writeUntil(Math.max(seconds, previous + 1 / 30));
          if (audio && first) throw new Error('Missing audio');
          await output.finalize();
          resolve(true);
          return;
        }
        if (!frame) throw new Error('Native video playback failed');
        const time = frame.timestamp / 1e6;
        if (!Number.isFinite(time) || time < 0) throw new Error('Invalid video timestamp');
        if (previous < 0) {
          if (time > 0.5) throw new Error('Missing start of video');
          output.addVideoTrack(videoSource);
          if (audioSource) output.addAudioTrack(audioSource);
          await output.start();
        }
        if (time > previous) {
          await writeUntil(time);
          ctx!.drawImage(frame, 0, 0, size.width, size.height);
          previous = previous < 0 ? 0 : time;
        }
        self.postMessage({ nextFrame: true });
      } finally {
        frame?.close();
      }
    }
    self.onmessage = (event: MessageEvent) => {
      void receive(event).catch(reject);
    };
    self.postMessage({ readFrames: true });
  }).finally(async () => {
    self.onmessage = null;
    await packets?.return?.(undefined);
  });
}
