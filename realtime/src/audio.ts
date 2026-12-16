import WebRtcAec3 from "@ennuicastr/webrtcaec3.js";

export const audio = {
  backend: "miniaudio",
  sampleRate: 24000,
  bitDepth: 16,
  channels: 1,
  bufferSize: 20,
} as const;

const bytesPerMs = (audio.sampleRate * 2) / 1000;
const blockSize = bytesPerMs * audio.bufferSize;
const rates = {
  sampleRateIn: audio.sampleRate,
  sampleRateOut: audio.sampleRate,
};

function mono(pcm: Uint8Array) {
  const samples = new Int16Array(
    pcm.buffer,
    pcm.byteOffset,
    pcm.byteLength / 2,
  );
  return [Float32Array.from(samples, (s) => s / 32768)];
}

export async function createAudio() {
  // AEC3 runs internally at 48 kHz. Realtime and both devices use 24 kHz PCM.
  const { AEC3 } = await WebRtcAec3();
  const echo = new AEC3(48000, 1, 1);
  const queue: Buffer[] = [];
  let reply:
    | {
        item_id: string;
        content_index: number;
        bytes: number;
        interrupted: boolean;
      }
    | undefined;

  return {
    append(item_id: string, content_index: number, pcm: Buffer) {
      if (reply?.item_id !== item_id)
        reply = { item_id, content_index, bytes: 0, interrupted: false };
      if (!reply.interrupted) queue.push(pcm);
    },

    // Feed the canceller what goes to the device, including silence between turns.
    render() {
      const block = Buffer.alloc(blockSize);
      let filled = 0;
      while (queue.length && filled < blockSize) {
        const head = queue[0];
        const n = head.copy(block, filled);
        filled += n;
        if (n === head.length) queue.shift();
        else queue[0] = head.subarray(n);
      }
      if (reply) reply.bytes += filled;
      echo.analyze(mono(block), rates);
      return block;
    },

    capture(chunk: Uint8Array) {
      const input = mono(chunk);
      const clean = new Float32Array(echo.processSize(input, rates));
      echo.process([clean], input, rates);
      const pcm = Int16Array.from(clean, (s) =>
        Math.max(-32768, Math.min(32767, Math.round(s * 32768))),
      );
      return Buffer.from(pcm.buffer);
    },

    interrupt() {
      if (!reply || reply.interrupted) return;
      reply.interrupted = true;
      if (!queue.length) return;
      queue.length = 0;
      return {
        item_id: reply.item_id,
        content_index: reply.content_index,
        audio_end_ms: Math.floor(reply.bytes / bytesPerMs),
      };
    },

    close: () => echo.free(),
  };
}
