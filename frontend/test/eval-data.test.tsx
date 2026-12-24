import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  catalog,
  evaluationHistory,
  measure,
  rowsFor,
  selectBatch,
  matchRows,
  outcomes,
  type Row,
} from "../src/eval-data.ts";
import { Highlights } from "../src/EvalResults.tsx";
import type { Detail, RunSummary } from "../../server/src/evaluations.ts";

function sample(
  id: string,
  value: number | null,
  candidate = "current",
  repeat = 1,
  suite = "prefix",
): Row {
  const key = [suite, id, candidate, repeat].join("/");
  return {
    id,
    version: 1,
    question: "fixture",
    suite,
    candidate,
    key,
    repeat,
    trial: {
      _id: key,
      id,
      candidate,
      suite,
      repeat,
      calls: 0,
      status: "ok",
      ms: 50,
    },
    grade: {
      score: value,
      trial: key,
      run: "a",
      batch: "b",
      source: "src",
      version: 1,
      caseId: id,
      candidate,
      suite,
      repeat,
      label: "graded",
      explanation: "fixture",
    },
  };
}
test("partial batches don't mix grades or turn missing results into passes", () => {
  const first = sample("wire", 100),
    second = sample("wire", null, "current", 2);
  const partial = {
    id: "new",
    date: "",
    source: "",
    grades: { [first.key]: first.grade! },
  };
  const complete = {
    ...partial,
    id: "old",
    grades: { ...partial.grades, [second.key]: second.grade! },
  };
  const data: Detail = {
    run: {
      _id: "a",
      model: "fixture",
      version: 1,
      repeat: 3,
      revision: "abc",
      live: false,
      source: "",
      node: "",
      platform: "",
      cases: [
        {
          id: first.id,
          candidate: first.candidate,
          suite: first.suite,
          question: first.question,
        },
      ],
    },
    trials: [first.trial!, second.trial!],
    batches: [partial, complete],
  };
  assert.equal(selectBatch(data, null), complete);
  const rows = rowsFor(data, selectBatch(data, "new"));
  assert.equal(rows.length, 3);
  assert.equal(rows[1].grade, undefined);
  assert.equal(rows[2].trial, undefined);
  assert.doesNotMatch(
    renderToStaticMarkup(<Highlights rows={rows} />),
    /Passed/,
  );
  assert.equal(outcomes([first]).wirePassed, true);
  assert.equal(selectBatch(data, "absent"), undefined);
});
test("deltas include zero, missing and unmatched repetitions, ranking requires full triples", () => {
  const a = sample("switch", 90, "current", 1, "ranking"),
    b = sample("switch", 80, "general", 1, "ranking"),
    c = sample("switch", 100, "baseline", 1, "ranking");
  const partial = sample("switch", 0, "current", 2, "ranking");
  const result = outcomes([a, b, c, partial]);
  assert.equal(result.plannedRanks, 2);
  assert.deepEqual(
    result.ranks.map((x) => x.mean),
    [90, 80, 100],
  );
  const previous = sample("switch", 0, "current", 1, "ranking");
  const pairs = matchRows([a, partial], [previous, b]);
  assert.deepEqual(
    pairs.map((p) => p.delta),
    [90, null, null],
  );
  assert.equal(pairs[2].right, undefined);
});
test("warm usage is weighted by eligible input tokens and retains measured zero", () => {
  const probe = (n: number, cached?: number) => {
    const row = sample(
      "cache",
      cached === undefined ? null : (100 * cached) / n,
    );
    row.grade!.metrics = {
      warmInput: n,
      ...(cached === undefined ? {} : { warmCached: cached }),
    };
    return row;
  };
  const stats = outcomes([probe(500, 0), probe(1000, 500), probe(200)]);
  assert.equal(stats.cached, 500);
  assert.equal(stats.warm, 1500);
  assert.equal(stats.cache.length, 2);
});

test("catalog stays visible without results and separates prefix checks from live usage", () => {
  const cache = sample("cache", 0);
  cache.grade!.metrics = { warmInput: 6229, warmCached: 0 };
  const wire = sample("wire", 100);
  const list = [wire, cache];
  const run: RunSummary = {
    id: "run",
    model: "synthetic",
    count: 2,
    planned: 2,
    suites: ["prefix"],
    date: null,
    estimated: false,
    revision: "abc",
    repeat: 1,
    live: true,
    version: 1,
    cases: list,
    trials: list.map((r) => r.trial!),
    batch: {
      id: "b",
      date: "",
      source: "src",
      grades: Object.fromEntries(list.map((r) => [r.key, r.grade!])),
    },
  };
  const offline = {
    ...run,
    id: "offline",
    cases: [wire],
    trials: [wire.trial!],
    live: false,
  };
  const missing = { ...run, id: "new", batch: undefined, trials: [] };
  const runs = [missing, offline, run];
  assert.equal(catalog.length, 4);
  assert.deepEqual(
    catalog.map((e) => evaluationHistory([], e).length),
    [0, 0, 0, 0],
  );
  assert.deepEqual(
    catalog.map((e) => evaluationHistory(runs, e).length),
    [3, 2, 0, 0],
  );
  const results = evaluationHistory(runs, catalog[1]);
  assert.equal(measure("cache", results[0]).count, 0);
  assert.equal(measure("cache", results[1]).value, "0%");
  assert.equal(results[1].rows.length, 1);
  const nav = [
    sample("thread-switch", 90, "current", 1, "ranking"),
    sample("keyboard", 55, "current", 1, "ranking"),
  ];
  const single = evaluationHistory(
    [{ ...run, cases: nav }],
    catalog[2],
    "keyboard",
  );
  assert.deepEqual(
    single[0].rows.map((r) => r.id),
    ["keyboard"],
  );
});

test("comparisons with different questions or graders keep both sides without a delta", () => {
  const a = sample("wire", 100),
    b = sample("wire", 0);
  assert.equal(matchRows([a], [b])[0].delta, 100);
  for (const changed of [
    { ...b, question: "different" },
    { ...b, version: 2 },
    { ...b, setup: "failed" },
    { ...b, grade: { ...b.grade!, source: "changed" } },
    { ...b, grade: { ...b.grade!, version: 2 } },
  ]) {
    const [pair] = matchRows([a], [changed]);
    assert.equal(pair.delta, null);
    assert.ok(pair.mismatch);
    assert.equal(pair.left, changed);
    assert.equal(pair.right, a);
  }
});
