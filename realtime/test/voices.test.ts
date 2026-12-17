import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVoice, voices, voiceTool } from "../src/voices.ts";

test("the tool advertises every built-in voice and cycles back after Willow", () => {
  const tool = voiceTool("willow");
  assert.equal(tool.name, "switch_voice");
  assert.equal(voices.length, 38);
  assert.equal(new Set(voices).size, voices.length);
  assert.ok(voices.includes("echo"));
  assert.ok(voices.includes("cedar"));
  assert.deepEqual(tool.parameters.properties.voice.enum, voices);
  assert.match(tool.description, /choose alloy/);
  for (const voice of voices) {
    assert.ok(tool.description.includes(voice));
    assert.equal(parseVoice(JSON.stringify({ voice })), voice);
  }
});

test("unsupported or malformed requests cannot change the voice", () => {
  for (const args of [
    "{",
    "null",
    "{}",
    '{"voice":"cove"}',
    '{"voice":"fable"}',
    '{"voice":["ash"]}',
    '{"voice":"ash","extra":true}',
  ])
    assert.equal(parseVoice(args), undefined);
});
