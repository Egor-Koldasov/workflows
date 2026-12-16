import assert from "node:assert/strict";
import { test } from "node:test";
import { createAudio } from "../src/audio.ts";

test("six seconds of irregular PCM chunks play in order and interruptions discard only the old reply", async (t) => {
  const stream = await createAudio();
  t.after(() => stream.close());
  const pcm = Buffer.alloc(6 * 24000 * 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i % 251;
  for (let i = 0; i < pcm.length; i += 3142)
    stream.append("first", 0, pcm.subarray(i, i + 3142));
  const blocks = Array.from({ length: 300 }, () => stream.render());
  assert.deepEqual(Buffer.concat(blocks), pcm);
  assert.equal(stream.interrupt(), undefined);

  stream.append("second", 1, pcm);
  stream.render();
  assert.deepEqual(stream.interrupt(), {
    item_id: "second",
    content_index: 1,
    audio_end_ms: 20,
  });
  stream.append("second", 1, pcm);
  assert.deepEqual(stream.render(), Buffer.alloc(960));
  stream.append("third", 0, pcm);
  assert.deepEqual(stream.render(), pcm.subarray(0, 960));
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
    if (i < 200) stream.append("one", 0, noise());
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
