import assert from "node:assert/strict";
import { test } from "node:test";
import { createAudio } from "../src/audio.ts";

test("Live plays ordered frames, drops stale backlog and clears on switch", async (t) => {
  const stream = await createAudio();
  t.after(() => stream.close());
  const pcm = Buffer.alloc(20 * 960);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i % 251;
  stream.append(Buffer.alloc(1000, 1));
  for (let i = 0; i < pcm.length; i += 3142)
    stream.append(pcm.subarray(i, i + 3142));
  const blocks = Array.from({ length: 20 }, () => stream.render());
  assert.deepEqual(Buffer.concat(blocks), pcm);
  assert.deepEqual(stream.render(), Buffer.alloc(960));
  stream.append(pcm);
  stream.clear();
  stream.append(Buffer.alloc(960, 42));
  assert.deepEqual(stream.render(), Buffer.alloc(960, 42));
  assert.deepEqual(stream.render(), Buffer.alloc(960));
});

test("delayed speaker echo is attenuated while an independent mic signal passes", async (t) => {
  const stream = await createAudio();
  t.after(() => stream.close());
  let seed = 1;
  function noise() {
    return Buffer.from(
      Int16Array.from({ length: 480 }, () => {
        seed = (seed * 16807) % 2147483647;
        return (seed / 2147483647 - 0.5) * 16000;
      }).buffer,
    );
  }
  function energy(b: Buffer) {
    let sum = 0;
    for (let i = 0; i < b.length; i += 2) sum += b.readInt16LE(i) ** 2;
    return sum;
  }

  const delay = Array.from({ length: 3 }, () => Buffer.alloc(960));
  let echo = 0,
    residual = 0,
    local = 0,
    transmitted = 0;
  for (let i = 0; i < 300; i++) {
    if (i < 200) stream.append(noise());
    const block = stream.render();
    const copy = Buffer.alloc(960);
    for (let j = 0; j < 960; j += 2)
      copy.writeInt16LE(block.readInt16LE(j) / 5, j);
    delay.push(copy);
    const input = i < 200 ? delay.shift()! : noise();
    const clean = stream.capture(input);
    if (i >= 50 && i < 200) {
      echo += energy(input);
      residual += energy(clean);
    }
    if (i >= 250) {
      local += energy(input);
      transmitted += energy(clean);
    }
  }
  assert.ok(residual < echo * 0.05);
  assert.ok(transmitted > local * 0.3);
});

test("local cue mixes softly over four frames without delaying speech or surviving clear", async (t) => {
  const stream = await createAudio();
  t.after(() => stream.close());
  const silence = Buffer.alloc(960);
  stream.cue();
  const tone = Buffer.concat(Array.from({ length: 4 }, () => stream.render()));
  const samples = new Int16Array(tone.buffer, tone.byteOffset, tone.length / 2);
  assert.ok(Math.max(...samples) > 900 && Math.max(...samples) <= 1000);
  assert.ok(Math.min(...samples) >= -1000);
  assert.equal(samples[0], 0);
  assert.equal(samples.at(-1), 0);
  assert.deepEqual(stream.render(), silence);
  stream.cue();
  const speech = Buffer.from(new Int16Array(samples.length).fill(32500).buffer);
  stream.append(speech);
  const mix = Buffer.concat(Array.from({ length: 4 }, () => stream.render()));
  for (let i = 0; i < samples.length; i++)
    assert.equal(mix.readInt16LE(i * 2), Math.min(32767, 32500 + samples[i]));
  assert.deepEqual(stream.render(), silence);
  stream.cue();
  stream.render();
  stream.clear();
  assert.deepEqual(stream.render(), silence);
});
