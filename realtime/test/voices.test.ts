import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVoice, voices, voiceTool } from "../src/voices.ts";

test("the tool advertises every built-in voice and cycles back after Cedar", () => {
  const tool = voiceTool("cedar");
  assert.equal(tool.name, "switch_voice");
  assert.deepEqual(tool.parameters.properties.voice.enum, [
    "alloy",
    "ash",
    "ballad",
    "coral",
    "echo",
    "sage",
    "shimmer",
    "verse",
    "marin",
    "cedar",
  ]);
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
