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
// Soft 80 ms bell with a smooth attack and release, about -30 dB peak.
const cueLength = (80 * bytesPerMs) / 2;
const tone = Int16Array.from({ length: cueLength }, (_, i) => {
  const envelope = Math.sin((Math.PI * i) / (cueLength - 1)) ** 2;
  return 1000 * envelope * Math.sin((2 * Math.PI * 740 * i) / audio.sampleRate);
});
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
  // AEC3 runs internally at 48 kHz. Live and both devices use 24 kHz PCM.
  const { AEC3 } = await WebRtcAec3();
  const echo = new AEC3(48000, 1, 1);
  const queue: Buffer[] = [];
  let queued = 0;
  let cues = 0;
  let position = 0;
  // Live streams speech and silence in order. Bound playout lag after network
  // stalls without interpreting overlapping user speech as a cancellation.
  const limit = 400 * bytesPerMs;

  return {
    append(pcm: Buffer) {
      queue.push(pcm);
      queued += pcm.length;
      while (queued > limit) {
        const head = queue[0];
        const drop = Math.min(queued - limit, head.length);
        if (drop === head.length) queue.shift();
        else queue[0] = head.subarray(drop);
        queued -= drop;
      }
    },

    cue() {
      cues++;
    },

    clear() {
      queue.length = 0;
      queued = 0;
      cues = position = 0;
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
      queued -= filled;
      // Mix locally without delaying Live's timeline or bypassing the AEC reference.
      for (let i = 0; cues && i < block.length; i += 2) {
        const mixed = block.readInt16LE(i) + tone[position++];
        block.writeInt16LE(Math.max(-32768, Math.min(32767, mixed)), i);
        if (position === tone.length) {
          position = 0;
          cues--;
        }
      }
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

    close: () => echo.free(),
  };
}
