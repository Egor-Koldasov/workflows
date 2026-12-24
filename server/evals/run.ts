import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { MongoClient } from "mongodb";
import { Journal } from "../../core/src/journal.ts";
import { modelName } from "../../core/src/model.ts";
import { discover } from "../../core/src/skills.ts";
import { Toolbox } from "../../core/src/tools.ts";
import {
  event,
  link,
  shutdown,
  startTelemetry,
  timed,
} from "../../core/src/telemetry.ts";
import { testMongo } from "../test/mongo.ts";
import { execute, limits, root } from "./engine.ts";
import { gradeWire, gradeCache, protocol, reuse } from "./prefix.ts";
import { ranking, gradeRanking } from "./ranking.ts";
import { visibility, gradeVisibility } from "./visibility.ts";
import {
  runRecord,
  type Sample,
  type Result,
  latestComplete,
} from "./records.ts";
import type { Trial, Grade, Scenario } from "./types.ts";

const {
  values,
  positionals: [command, id, filter, ...rest],
} = parseArgs({
  allowPositionals: true,
  options: {
    live: { type: "boolean" },
    suite: { type: "string", default: "all" },
    repeat: { type: "string", default: "1" },
    detail: { type: "boolean" },
  },
});
const version = 1;
const revision = () =>
  execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const source = () => {
  const hash = createHash("sha256");
  for (const file of readdirSync(import.meta.dirname)
    .filter((f) => f.endsWith(".ts"))
    .sort())
    hash.update(readFileSync(join(import.meta.dirname, file)));
  return hash.digest("hex");
};
function grade(t: Trial): Grade {
  if (!t.attempts?.length)
    return {
      score: null,
      label: "missing",
      explanation: t.error ?? "No attempts",
    };
  if (t.suite === "ranking") return gradeRanking(t);
  if (t.suite === "visibility") return gradeVisibility(t);
  return t.id === "wire" ? gradeWire(t) : gradeCache(t);
}
function show(r: Result) {
  console.log(
    r.caseId,
    r.candidate,
    r.label,
    r.score == null ? "—" : +r.score.toFixed(2),
    r.metrics ?? "",
    r.trial,
  );
}
function report(rows: Result[]) {
  const candidates = ["current", "general", "baseline"];
  const ranked = rows.filter((r) => r.suite === "ranking");
  if (ranked.length) {
    const complete = ranked.filter((r) =>
      candidates.every((c) =>
        ranked.some(
          (t) =>
            t.caseId === r.caseId &&
            t.repeat === r.repeat &&
            t.candidate === c &&
            t.score != null,
        ),
      ),
    );
    const totals = candidates
      .map((candidate) => {
        const scores = complete.filter((r) => r.candidate === candidate);
        return {
          candidate,
          n: scores.length,
          mean: scores.length
            ? scores.reduce((n, r) => n + r.score!, 0) / scores.length
            : null,
        };
      })
      .sort((a, b) => (b.mean ?? 0) - (a.mean ?? 0));
    console.log("Ranking on matched trials", totals);
  }
  const visible = rows.filter((r) => r.suite === "visibility");
  if (visible.length)
    console.log(
      "Visibility",
      visible.filter((r) => r.label === "correct").length,
      "grounded correct of",
      visible.filter((r) => r.score != null).length,
      "scored,",
      visible.length,
      "attempted",
    );
}

async function main() {
  if (
    !["run", "inspect", "regrade", "compare"].includes(command) ||
    rest.length > 0 ||
    (command === "run" && !!id) ||
    (command !== "run" && (!id || values.live))
  )
    throw Error(
      "Usage: npm run eval -- run [--live] [--suite prefix|visibility|ranking] [--repeat 1..3] | inspect RUN [TRIAL] [--detail] | regrade RUN | compare RUN RUN",
    );
  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 3)
    throw Error("repeat must be 1..3");
  const dbClient = new MongoClient(
    process.env.MONGODB_URI ||
      readFileSync(join(homedir(), ".config/vps1-mongo/uri"), "utf8").trim(),
    { serverSelectionTimeoutMS: 5000 },
  );
  const db = dbClient.db(process.env.MONGODB_DB || "workflows");
  const runs = db.collection<{ _id: string; [k: string]: unknown }>(
    "eval_runs_v1",
  );
  const trials = db.collection<Sample>("eval_trials_v1");
  const grades = db.collection<Result>("eval_grades_v1");
  const sourceId = source();
  const batch = randomUUID();
  let done = 0,
    total = 0;
  function progress(run: string) {
    if (!process.send) return;
    if (!process.connected) throw Error("Evaluation owner disconnected");
    process.send({ run, batch, total, done }, () => {});
  }
  async function score(t: Sample) {
    const result = {
      ...grade(t),
      version,
      batch,
      trial: t._id,
      run: t.run,
      source: sourceId,
      caseId: t.id,
      suite: t.suite,
      candidate: t.candidate,
      repeat: t.repeat,
      at: new Date(),
    };
    await grades.insertOne(result);
    done++;
    progress(t.run);
    event("workflows.eval.grade", "Recorded grade", {
      ...result,
      at: result.at.toISOString(),
    });
    show(result);
    return result;
  }
  try {
    if (command !== "run") {
      for (const key of command === "compare" ? [id, filter] : [id]) {
        if (!key) throw Error("Missing run ID");
        const run = await runs.findOne({ _id: key });
        if (!run) throw Error("Run unavailable");
        const history = await grades
          .find({ run: key })
          .sort({ at: -1 })
          .toArray();
        const ids = await trials.distinct("_id", { run: key });
        const latest = latestComplete(history, ids);
        const samples = await trials
          .find({
            run: key,
            ...(command === "inspect" && filter && { _id: filter }),
          })
          .toArray();
        console.log(
          "Run",
          key,
          run.revision,
          run.model,
          run.live ? "live" : "offline",
          samples.length,
          "trials",
        );
        if (values.detail) console.log(JSON.stringify(run, null, 2));
        console.log(
          run.at instanceof Date
            ? "Started " + run.at.toISOString()
            : "First saved grade (start unavailable) " +
                (history.at(-1)?.at.toISOString() ?? "unknown"),
        );
        if (filter && command === "inspect" && !samples.length)
          throw Error("Missing run trial");
        if (command !== "regrade")
          console.log(
            "Grade batch",
            latest.values().next().value?.batch ?? "none",
          );
        const results: Result[] = [];
        if (command === "regrade") {
          total = samples.length;
          progress(key);
        }
        for (const t of samples) {
          if (command === "regrade") results.push(await score(t));
          else {
            const g = latest.get(t._id);
            if (g) {
              show(g);
              results.push(g);
            } else console.log("No grade", t._id);
            if (command === "inspect")
              console.log(
                JSON.stringify(
                  values.detail
                    ? t
                    : {
                        trace: t.trace,
                        status: t.status,
                        ms: t.ms,
                        final: t.final,
                        explanation: g?.explanation,
                        attempts: t.attempts.map(
                          ({ request, response, wire, ...a }) => a,
                        ),
                      },
                  null,
                  2,
                ),
              );
          }
        }
        report(results);
      }
      return;
    }
    if (process.env.TEST_MONGODB_URI)
      throw Error("Unset TEST_MONGODB_URI to force a disposable local journal");
    const cases: Scenario[] = [
      protocol,
      ...(values.live ? [reuse, ...ranking, ...visibility] : []),
    ].filter((s) => values.suite === "all" || s.suite === values.suite);
    if (!cases.length)
      throw Error("Choose prefix or use --live for behavioral scores");
    const run = randomUUID();
    const policy = { repeat, limits, live: !!values.live };
    const metadata = {
      _id: run,
      version,
      revision: revision(),
      agentDirty: !!execFileSync(
        "git",
        [
          "status",
          "--porcelain",
          "--",
          "core",
          "package-lock.json",
          "frontend/src/main.tsx",
          "server/src",
        ],
        { encoding: "utf8" },
      ).trim(),
      source: sourceId,
      node: process.version,
      platform: process.platform,
      model: modelName,
      ...policy,
      prompt: readFileSync(join(root, "prompt.md"), "utf8"),
      skills: [...discover(join(root, "skills"))].map(([name, s]) => ({
        name,
        description: s.description,
        body: s.load(),
      })),
      tools: new Toolbox(root, []).definitions,
      cases: cases.map(({ makeDevice, ...s }) => s),
      cost: null,
    };
    await runs.insertOne(runRecord(metadata));
    event("workflows.eval.run", "Recorded evaluation policy", {
      run,
      source: sourceId,
      policy,
      caseCount: cases.length,
    });
    console.log("Run", run);
    total = cases.length * repeat;
    progress(run);
    const local = await testMongo();
    const temp = new MongoClient(local.uri, { serverSelectionTimeoutMS: 5000 });
    // Only API-launched jobs have IPC. Never continue spending after the API exits.
    const stop = () => void local.close().finally(() => process.exit(1));
    if (process.send) process.once("disconnect", stop);
    try {
      if (process.send && !process.connected)
        throw Error("Evaluation owner disconnected");
      const store = new Journal(temp.db("eval_" + run));
      await store.init();
      const results: Result[] = [];
      for (let n = 1; n <= repeat; n++)
        for (const scenario of cases) {
          const key = randomUUID();
          const sample = await timed(
            "workflows.eval.trial",
            {
              "eval.run": run,
              "eval.trial": key,
              "eval.case": scenario.id,
              "eval.candidate": scenario.candidate,
            },
            async () => {
              const started = Date.now();
              const t = await execute(
                store,
                scenario,
                key,
                values.live ? "live" : undefined,
              );
              const row = {
                ...t,
                _id: key,
                run,
                repeat: n,
                trace: link()?.traceId,
                version,
                ms: Date.now() - started,
              };
              await trials.insertOne(row);
              event("workflows.eval.result", "Saved synthetic trial", {
                status: t.status,
                steps: t.attempts.length,
                ms: row.ms,
              });
              return row;
            },
          );
          results.push(await score(sample));
          if (
            sample.attempts.some((a) =>
              [401, 403, 429].includes(a.http ?? 0),
            ) ||
            (sample.status === "error" && !sample.attempts.length)
          )
            throw Error("Provider unavailable, stopped before further calls");
        }
      report(results);
    } finally {
      process.off("disconnect", stop);
      await temp.close();
      await local.close();
    }
  } finally {
    await dbClient.close();
  }
}
startTelemetry("workflows-evals");
const parent = process.env.WORKFLOWS_EVAL_PARENT?.match(
  /^([a-f\d]{32}):([a-f\d]{16})$/,
);
try {
  await timed(
    "workflows.eval.command",
    { "eval.command": command || "unknown" },
    main,
    parent
      ? { traceId: parent[1], spanId: parent[2], traceFlags: 1, isRemote: true }
      : undefined,
  );
} catch (e) {
  const message = e instanceof Error ? e.message : "";
  console.error(
    /^(Usage:|Choose prefix|Unset TEST|Run unavailable|Missing run|Provider unavailable|repeat must)/.test(
      message,
    )
      ? message
      : "Evaluation interrupted. Check local MongoDB and Workflows access.",
  );
  process.exitCode = 1;
} finally {
  await shutdown();
}
