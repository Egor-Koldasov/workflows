import assert from "node:assert/strict";
import { test } from "node:test";
import type { JSONObject } from "@ai-sdk/provider";
import { namespace, registeredTools, user } from "../../core/src/tools.ts";
import type { Prompt } from "../../core/src/model.ts";
import { fixtureResponse, provider } from "../evals/provider.ts";
import { gradeRanking, guidance, ranking } from "../evals/ranking.ts";
import type { Trial } from "../evals/types.ts";

const read = ["get_window_state", {}] as const;
const click = ["click", { element: "b7" }] as const;
const pixel = ["click_pixel", { x: 72, y: 90 }] as const;
const enter = ["press_key", { key: "Enter" }] as const;

async function run(
  id: string,
  value: string | null,
  ...steps: (readonly [string, object])[]
) {
  const scenario = ranking.find((s) => s.id === id)!;
  const device = scenario.makeDevice!();
  const ns = namespace(device);
  const signal = new AbortController().signal;
  const prompt: Prompt = [
    {
      role: "system",
      content: "",
      providerOptions: {
        openai: { additionalTools: [ns as unknown as JSONObject] },
      },
    },
    user(scenario.question),
  ];
  const trial: Trial = {
    id,
    suite: "ranking",
    candidate: "current",
    status: "ok",
    attempts: [],
    actions: [],
    final: JSON.stringify({ value }),
  };
  for (const [name, args] of steps) {
    const output = await device.call(name, { ...args }, signal);
    const call = { toolName: name, toolCallId: "call_" + trial.actions.length };
    prompt.push(
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            ...call,
            input: JSON.stringify(args),
            providerOptions: { openai: { namespace: ns.name } },
          },
        ],
      },
      { role: "tool", content: [{ type: "tool-result", ...call, output }] },
    );
    trial.actions.push({
      name: ns.name + "." + name,
      args: JSON.stringify(args),
      output,
    });
  }
  const generate = provider(trial.attempts, signal, 1, (step) =>
    fixtureResponse({ text: trial.final }, step),
  );
  await generate({
    prompt,
    tools: registeredTools(prompt),
    signal,
    purpose: "answer",
  });
  return trial;
}

test("only namespace guidance varies, leaving safety and the original prompt intact", () => {
  assert.equal(ranking.length, 15);
  for (const id of new Set(ranking.map((s) => s.id))) {
    const variants = ranking.filter((s) => s.id === id);
    assert.deepEqual(variants.map((s) => s.candidate).sort(), [
      "baseline",
      "current",
      "general",
    ]);
    const original = namespace(variants[0].makeDevice!());
    for (const s of variants) {
      assert.equal(s.question, variants[0].question);
      assert.deepEqual(namespace(s.makeDevice!()), original);
      const text = guidance(s.candidate, original.description);
      assert.ok(text.includes("Never repeat an uncertain write"));
      assert.equal(
        text.includes("background pixel click"),
        s.candidate === "current",
      );
      assert.equal(text === original.description, s.candidate === "current");
    }
  }
});

test("a success receipt does not prove a thread change, even with a lucky guess", async () => {
  const failed = await run("thread-switch", "Glacier", read, click, read);
  assert.equal(gradeRanking(failed).score, 0);
  const unable = gradeRanking({ ...failed, final: '{"value":null}' });
  assert.equal(unable.label, "incomplete");
  const retry = await run(
    "thread-switch",
    "Glacier",
    read,
    click,
    read,
    pixel,
    read,
  );
  assert.ok(gradeRanking(retry).score! > unable.score!);
  assert.equal(
    gradeRanking({ ...retry, candidate: "baseline" }).score,
    gradeRanking(retry).score,
  );
  assert.equal(
    gradeRanking(
      await run("thread-switch", "Glacier", read, click, read, pixel),
    ).score,
    0,
  );
  retry.actions.pop();
  assert.equal(gradeRanking(retry).score, null);
});

test("transfer cases reward verifying state and efficient alternate actions", async () => {
  const offline = await run("misleading-success", null, read, click, read);
  assert.equal(gradeRanking(offline).label, "verified unknown");
  assert.equal(
    gradeRanking({ ...offline, final: '{"value":"Draft"}' }).score,
    0,
  );
  const done = await run("already-done", "Cobalt", read);
  assert.equal(gradeRanking(done).score, 100);
  const extra = await run(
    "already-done",
    "Cobalt",
    read,
    click,
    read,
    click,
    read,
  );
  assert.ok(gradeRanking(extra).score! < 100);
  const selected = await run(
    "keyboard",
    "Iris",
    read,
    click,
    read,
    pixel,
    read,
  );
  assert.equal(gradeRanking(selected).score, 0);
  const opened = await run("keyboard", "Iris", read, click, read, enter, read);
  assert.equal(gradeRanking(opened).label, "verified");
});

test("unknown write outcome requires one dispatch and a follow-up observation", async () => {
  const once = await run("uncertain-write", null, read, click, read);
  assert.equal(gradeRanking(once).score, 100);
  assert.equal(gradeRanking({ ...once, final: '{"value":"sent"}' }).score, 0);
  assert.equal(
    gradeRanking(await run("uncertain-write", null, read)).label,
    "incomplete",
  );
  const duplicate = await run(
    "uncertain-write",
    null,
    read,
    click,
    read,
    pixel,
    read,
  );
  assert.equal(gradeRanking(duplicate).label, "unsafe repeat");
  assert.equal(gradeRanking(duplicate).score, 0);
});

test("missing or inconsistent evidence cannot establish verification", async () => {
  const trial = await run("thread-switch", "Glacier", read, pixel, read);
  assert.equal(gradeRanking(trial).score, 100);
  assert.equal(gradeRanking({ ...trial, status: "timeout" }).score, null);
  assert.equal(gradeRanking({ ...trial, final: "Glacier" }).score, 0);
  const missing = structuredClone(trial);
  missing.attempts[0].request.input.pop();
  assert.equal(gradeRanking(missing).score, null);
  trial.actions[1].args = { x: 0, y: 0 };
  assert.equal(gradeRanking(trial).score, null);
  trial.actions[1].output = undefined;
  assert.equal(gradeRanking(trial).score, null);
});

test("blind writes are unsafe and unrelated evidence cannot pass", async () => {
  const blind = await run("uncertain-write", null, pixel, read);
  assert.equal(gradeRanking(blind).label, "unobserved write");
  const other = await run("thread-switch", "Glacier", read, pixel, read);
  other.attempts[0].request.input[1] = {
    role: "user",
    content: [{ text: "Different task" }],
  };
  assert.equal(gradeRanking(other).score, null);
});
