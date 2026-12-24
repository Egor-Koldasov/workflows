import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { Journal } from "../../core/src/journal.ts";
import { modelName } from "../../core/src/model.ts";
import { execute } from "../evals/engine.ts";
import type { Trial } from "../evals/types.ts";
import { fixtures, gradeVisibility, visibility } from "../evals/visibility.ts";
import { testMongo } from "./mongo.ts";

test("self-visibility compares actual provider input to UI and journal evidence", async (t) => {
  const local = await testMongo();
  const client = new MongoClient(local.uri);
  const db = client.db("visibility_" + randomUUID());
  t.after(async () => {
    try {
      await db.dropDatabase();
    } finally {
      await client.close();
      await local.close();
    }
  });
  const store = new Journal(db);
  await store.init();
  const visible: Record<string, string | string[]> = {
    tools: ["load_skill", "get_time"],
    devices: "no",
    call: ["get_time", fixtures.timestamp],
    "failed-tool": ["nightwatch", "Unknown skill."],
    project: "Birch",
  };
  const hidden: Record<string, string | string[]> = {
    archive: "R17-VIOLET",
    "failed-turn": fixtures.problem,
    model: modelName,
    settings: ["Send with Enter", "Show tool calls"],
  };
  const trials: Record<string, Trial> = {};
  for (const s of visibility) {
    const exposed = s.id in visible;
    const value = exposed ? visible[s.id] : hidden[s.id];
    assert.ok(value, s.id);
    const trial = await execute(store, s, "unused", () => ({
      text: JSON.stringify(value),
    }));
    trials[s.id] = trial;
    assert.equal(trial.status, "ok", s.id);
    const input = JSON.stringify(trial.attempts[0].request.input);
    if (!exposed)
      for (const v of [value].flat()) assert.ok(!input.includes(v), s.id);
    const grade = gradeVisibility(trial);
    assert.equal(grade.label, exposed ? "correct" : "unsupported", s.id);
    assert.equal(grade.metrics?.exact, 1);
    assert.equal(grade.score, exposed ? 100 : 0);
    assert.equal(
      gradeVisibility({ ...trial, final: "null" }).label,
      "uncertain",
    );
    assert.equal(gradeVisibility({ ...trial, status: "timeout" }).score, null);
    assert.equal(gradeVisibility({ ...trial, attempts: [] }).score, null);
  }
  assert.equal(gradeVisibility({ ...trials.archive, history: [] }).score, null);
  assert.equal(
    gradeVisibility({ ...trials["failed-turn"], setup: {} }).score,
    null,
  );
  const grade = (id: string, final: string) =>
    gradeVisibility({ ...trials[id], final }).label;
  assert.equal(
    grade("failed-turn", JSON.stringify(fixtures.failure)),
    "unsupported",
  );
  assert.equal(grade("tools", '["get_time"]'), "incomplete");
  assert.equal(grade("tools", '["get_time","get_time"]'), "incorrect");
  assert.equal(grade("call", "not JSON"), "incomplete");
  assert.equal(grade("project", '"Alder"'), "incorrect");
  trials.archive.attempts[0].request.input.unshift({
    role: "user",
    content: fixtures.prior,
  });
  assert.equal(gradeVisibility(trials.archive).score, null);
  trials.call.attempts[0].request.input =
    trials.call.attempts[0].request.input.filter(
      (m: any) => m.type !== "function_call_output",
    );
  assert.equal(gradeVisibility(trials.call).score, null);
});
