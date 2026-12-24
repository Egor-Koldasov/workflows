import { runRecord, latestComplete, type Result } from "../evals/records.ts";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { Journal } from "../../core/src/journal.ts";
import { clean } from "../../core/src/telemetry.ts";
import { namespace } from "../../core/src/tools.ts";
import { execute } from "../evals/engine.ts";
import {
  extendsRequest,
  gradeWire,
  gradeCache,
  protocol,
  reuse,
} from "../evals/prefix.ts";
import { fingerprint, usage } from "../evals/provider.ts";
import { gradeRanking, ranking } from "../evals/ranking.ts";
import type { Attempt } from "../evals/types.ts";
import { testMongo } from "./mongo.ts";

test("agent evals use the production journal, isolated workers and real provider serialization", async (t) => {
  const local = await testMongo(),
    client = new MongoClient(local.uri);
  const db = client.db("eval_test_" + randomUUID());
  t.after(async () => {
    try {
      await db.dropDatabase();
    } finally {
      await client.close();
      await local.close();
    }
  });
  const journal = new Journal(db);
  await journal.init();
  await assert.rejects(execute(journal, reuse, "demo"), /opt-in/);
  const wire = await execute(journal, protocol, "seed");
  assert.equal(gradeWire(wire).score, 100);
  for (const index of [0, 1, 2, 3, 4, 5, 6]) {
    const damaged = structuredClone(wire);
    damaged.attempts[index].request.instructions = "moved";
    assert.equal(gradeWire(damaged).score, 0);
    delete damaged.attempts[index].request.instructions;
    (damaged.attempts[index].request.input[0] as Record<string, string>).role =
      "system";
    assert.equal(gradeWire(damaged).score, 0);
  }
  for (const part of ["call", "text", "image", "disable", "enable"]) {
    const broken = structuredClone(wire);
    // Propagate the corrupted item into every later step. Simple prefix checks alone would pass.
    for (const a of broken.attempts) {
      for (const item of a.request.input as any[]) {
        if (part === "call" && item.type === "function_call")
          item.name = "wrong";
        if (part === "text" && item.type === "function_call_output")
          item.output[0].text = "sample_end";
        if (part === "image" && item.type === "function_call_output")
          item.output[1].image_url = "data:image/png;base64,ZZZZ";
        if (
          item.role === "developer" &&
          String(item.content).startsWith("Current capabilities") &&
          ((part === "disable" && !item.content.includes(".read_sample")) ||
            (part === "enable" && item.content.includes(".read_sample")))
        )
          item.content = "unrelated";
      }
    }
    assert.equal(gradeWire(broken).score, 0, part);
  }
  const changed = structuredClone(wire);
  changed.attempts[1].request.input.shift();
  assert.equal(gradeWire(changed).score, 0);
  assert.equal(gradeWire({ ...wire, attempts: [] }).score, null);
  const cache = await execute(journal, reuse, "fixed", () => ({ text: "OK" }));
  for (const a of cache.attempts) a.input = 3000;
  assert.equal(gradeCache(cache).score, null);
  for (const a of cache.attempts) a.cached = 0;
  assert.equal(gradeCache(cache).score, 0);
  cache.attempts[1].cached = 1500;
  assert.equal(gradeCache(cache).score, 25);
  assert.equal(gradeCache({ ...cache, status: "timeout" }).score, null);
  cache.attempts[0].input = 1000;
  assert.equal(gradeCache(cache).label, "short prefix");
  const descriptions = new Set();
  for (const scenario of ranking.filter((s) => s.id === "thread-switch")) {
    const r = await execute(journal, scenario, "demo", (step, d) => {
      const ns = namespace(d!).name;
      if (step === 4) return { text: '{"value":"Glacier"}' };
      return step === 2
        ? { namespace: ns, name: "click_pixel", args: { x: 72, y: 90 } }
        : { namespace: ns, name: "get_window_state", args: {} };
    });
    assert.equal(gradeRanking(r).score, 100, scenario.candidate);
    const raw = JSON.stringify(r.attempts[0].request);
    assert.ok(!raw.includes("Glacier"));
    descriptions.add(raw);
  }
  assert.equal(descriptions.size, 3);
});
test("identical redaction cannot mask a wire change", () => {
  function frame(secret: string, extra = false): Attempt {
    const request = {
      input: [
        { content: "password=" + secret },
        ...(extra ? [{ content: "end" }] : []),
      ],
      model: "fixture",
    };
    return {
      request: clean(request, true),
      wire: fingerprint(request, 1),
      ms: 1,
      retry: 0,
      purpose: "answer",
      step: 1,
    };
  }
  const initial = frame("first-fixture");
  const changed = frame("second-fixture", true);
  assert.deepEqual(initial.request.input[0], changed.request.input[0]);
  assert.ok(!JSON.stringify(initial).includes("first-fixture"));
  assert.equal(extendsRequest(initial, changed), false);
  assert.equal(extendsRequest(initial, frame("first-fixture", true)), true);
});
test("raw terminal usage distinguishes a missing field, explicit zero, and a write", () => {
  const result = (details: unknown) =>
    usage([
      {
        type: "response.completed",
        response: {
          usage: { input_tokens: 3000, input_tokens_details: details },
        },
      },
    ]);
  assert.equal(result({}).cached, undefined);
  assert.equal(result({ cached_tokens: 0 }).cached, 0);
  assert.equal(result({ cached_tokens: 0 }).written, undefined);
  assert.equal(result({ cache_write_tokens: 0 }).written, 0);
  assert.equal(result({ cache_write_tokens: 2048 }).written, 2048);
  assert.equal(usage([]).outcome, undefined);
});

test("run metadata preserves dates, records the dependency lock and redacts secrets", () => {
  const run = runRecord({
    _id: "synthetic",
    secret: "FakeValueNeverLog",
    prompt: "hello",
  });
  assert.ok(run.at instanceof Date && Number.isFinite(run.at.getTime()));
  assert.match(run.lockSha256, /^[a-f0-9]{64}$/);
  assert.equal(run.secret, "[REDACTED]");
  assert.equal(run.prompt, "hello");
});
test("interrupted regrading never displaces a complete grade set", () => {
  const grade = (trial: string, batch: string) => ({ trial, batch }) as Result;
  const complete = latestComplete(
    [grade("one", "new"), grade("two", "old"), grade("one", "old")],
    ["one", "two"],
  );
  assert.equal(complete.get("one")?.batch, "old");
});
