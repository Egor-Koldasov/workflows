import { test } from "node:test";
import assert from "node:assert/strict";
import { Reader } from "../inspector/files.ts";
import { detail, payload } from "../inspector/detail.ts";
import { Timeline } from "../inspector/model.ts";
import { requests } from "../inspector/steps.ts";

function row(event: string, fields: Record<string, unknown> = {}) {
  return JSON.stringify({
    time: "2026-12-17T00:00:00Z",
    run: "run1",
    session: "abc",
    event,
    ...fields,
  });
}

test("file reader joins split UTF-8 on append and resets on truncation", async () => {
  const reader = new Reader();
  const one = row("live.started") + "\n";
  const two = row("transcript", { speaker: "user", text: "Привет🌍" }) + "\n";
  const bytes = new TextEncoder().encode(one + two);
  const file = (data: Uint8Array<ArrayBuffer> | string) =>
    new File([data], "sample.jsonl", { lastModified: 1 });
  await reader.read(file(bytes.slice(0, -5)), true);
  assert.equal(reader.partial, true);
  assert.equal(reader.timeline.lines, 1);
  const original = reader.timeline;
  await reader.read(file(bytes), true);
  assert.equal(reader.timeline, original);
  assert.equal(reader.timeline.latest?.items[1].rows[0].data.text, "Привет🌍");
  assert.equal(await reader.read(file(bytes), true), false);
  await reader.read(file("bad\n" + two), true);
  assert.notEqual(reader.timeline, original);
  assert.equal(reader.timeline.skipped, 1);
  assert.equal(reader.timeline.latest?.items[0].id, 2);
  const snapshot = new Reader();
  await snapshot.read(file(two.trim()), false);
  assert.equal(snapshot.timeline.lines, 1);
});

test("step inspection shows the actual input and output with scoped tools and isolated runs", () => {
  const log = new Timeline();
  const append = (event: string, data: object) =>
    log.append(row(event, { delegation: "job", ...data }));
  append("delegation.created", {});
  const user = {
    role: "user",
    content: JSON.stringify({ latest_user_speech: "Check work", context: [] }),
  };
  const body = {
    instructions: "Use the guide",
    input: [user],
    tools: [{ name: "load_skill" }],
  };
  append("backend.request", { body, step: 1 });
  const call = {
    type: "function_call",
    call_id: "tool1",
    name: "load_skill",
    arguments: '{"name":"sample"}',
  };
  append("backend.response", { output: [call] });
  append("tool.call", { name: "load_skill", call: "tool1" });
  append("tool.result", { call: "tool1", loaded: true });
  append("backend.request", {
    step: 2,
    body: {
      ...body,
      input: [
        user,
        call,
        {
          type: "function_call_output",
          output: "Actual guide",
          call_id: "tool1",
        },
      ],
    },
  });
  append("backend.response", {
    output: [
      {
        type: "message",
        content: [{ type: "output_text", text: "<img onerror=attack>" }],
      },
    ],
    status: "completed",
  });
  append("backend.error", { session: "new" });
  append("backend.error", { run: "other" });
  const run = log.runs.get("run1")!;
  const item = run.items[0];
  assert.equal(run.items[1].parent, item);
  const steps = requests(item);
  assert.equal(steps.length, 2);
  assert.equal(steps[1].error, undefined);
  assert.equal(steps[0].tools.length, 2);
  assert.equal(steps[1].tools.length, 0);
  assert.deepEqual(steps[0].request.body, body);
  assert.doesNotMatch(JSON.stringify(payload(item, 0)), /Actual guide/);
  const html = detail(item, run, false, 1);
  assert.match(html, /Actual guide/);
  assert.match(html, /Use the guide/);
  assert.match(html, /&lt;img onerror=attack&gt;/);
  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(detail(item, run, true, 1), /<img/);
});

test("older traces mark missing fields and do not invent request bodies or playback", () => {
  const log = new Timeline();
  log.append(row("live.started", { model: "voice" }));
  log.append(
    row("transcript", {
      speaker: "assistant",
      text: "secret=masked",
      output_muted: true,
    }),
  );
  for (const event of [
    "backend.input",
    "backend.request",
    "backend.response",
    "backend.request",
  ])
    log.append(
      row(event, {
        delegation: "legacy",
        latest_user_speech: "original speech",
        text: "answer",
      }),
    );
  const run = log.latest!;
  const [, voice, job] = run.items;
  assert.match(detail(voice, run, false, 0), /Output was muted/);
  assert.doesNotMatch(detail(voice, run, true, 0), /masked/);
  assert.match(detail(job, run, false, 1), /inferred input/);
  assert.match(detail(job, run, false, 1), /original speech/);
  assert.equal(requests(job)[1].request.body, undefined);
  assert.match(JSON.stringify(payload(job, 1)), /Older trace/);
});
