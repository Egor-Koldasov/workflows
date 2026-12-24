import type { FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import { z } from "zod";
import { clean, timed } from "../../core/src/telemetry.ts";
import { latestComplete, type Sample, type Result } from "../evals/records.ts";
import { EvalJobs, jobRequest } from "./eval-jobs.ts";

type StoredRun = {
  _id: string;
  at?: Date;
  model: string;
  live: boolean;
  repeat: number;
  version: number;
  revision: string;
  source: string;
  agentDirty?: boolean;
  lockSha256?: string;
  platform: string;
  node: string;
  cases: {
    id: string;
    candidate: string;
    suite: string;
    setup?: string;
    question: string;
  }[];
};
export type RunSummary = {
  id: string;
  date: string | null;
  estimated: boolean;
  model: string;
  live: boolean;
  planned: number;
  count: number;
  repeat: number;
  suites: string[];
  agentDirty?: boolean;
  cases: StoredRun["cases"];
  version: number;
  trials: TrialSummary[];
  batch?: Batch;
  revision: string;
};
export type TrialSummary = Pick<
  Sample,
  "_id" | "id" | "suite" | "candidate" | "status" | "repeat" | "ms"
> & { calls: number };
export type Batch = {
  id: string;
  date: string;
  source: string;
  grades: Record<string, Omit<Result, "at">>;
};
export type Detail = {
  run: Omit<StoredRun, "at"> & { at?: string | null };
  trials: TrialSummary[];
  batches: Batch[];
};

const trialFields = {
  run: 1,
  _id: 1,
  id: 1,
  candidate: 1,
  repeat: 1,
  status: 1,
  ms: 1,
  suite: 1,
  calls: { $size: { $ifNull: ["$actions", []] } },
};
function batchesOf(results: Result[]) {
  const batches = new Map<string, Batch>();
  for (const { at, ...g } of results) {
    if (!batches.has(g.batch))
      batches.set(g.batch, {
        id: g.batch,
        date: at.toISOString(),
        source: g.source,
        grades: Object.create(null),
      });
    batches.get(g.batch)!.grades[g.trial] = g;
  }
  return [...batches.values()];
}
function groupByRun<T extends { run: string }>(items: T[]) {
  const result = new Map<string, T[]>();
  for (const item of items) {
    if (!result.has(item.run)) result.set(item.run, []);
    result.get(item.run)!.push(item);
  }
  return result;
}
const routes = "/api/evals";
const runId = z.object({ run: z.uuid() });
const unknown = () =>
  Object.assign(Error("Evaluation unavailable"), { statusCode: 404 });
const safe = <T>(data: T): T => clean(JSON.parse(JSON.stringify(data)), true);

export function evaluationRoutes(
  app: FastifyInstance,
  db: Db,
  jobs = new EvalJobs(),
) {
  const runs = db.collection<StoredRun>("eval_runs_v1");
  const trials = db.collection<Sample>("eval_trials_v1");
  const grades = db.collection<Result>("eval_grades_v1");
  // The host and origin policy of the parent API still applies. Refuse test
  // scopes and direct cross-origin requests even if this plugin is used alone.
  app.register(async (api) => {
    api.addHook("onRequest", async (req, reply) => {
      const host = req.headers.host ?? "";
      const origin = req.headers.origin;
      if (
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip) ||
        !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host) ||
        ((origin !== undefined || req.method === "POST") &&
          origin !== "http://" + host) ||
        (req.headers["sec-fetch-site"] &&
          req.headers["sec-fetch-site"] !== "same-origin") ||
        req.headers["x-workflows-evaluations"] !== "1" ||
        req.url.includes("?")
      )
        return reply.code(403).send({ error: "Local owner access required" });
    });
    api.get(routes, () =>
      timed("workflows.evals.history", {}, async () => {
        // Read only plans, trial headers and grades. Payloads and agent config
        // stay on the existing per-trial and per-run routes.
        const [history, rows, results] = await Promise.all([
          runs
            .find(
              {},
              {
                projection: {
                  _id: 1,
                  at: 1,
                  model: 1,
                  live: 1,
                  repeat: 1,
                  revision: 1,
                  agentDirty: 1,
                  version: 1,
                  cases: 1,
                },
              },
            )
            .toArray(),
          trials
            .aggregate<TrialSummary & { run: string }>([
              { $project: trialFields },
            ])
            .toArray(),
          grades.find({}).sort({ at: -1 }).toArray(),
        ]);
        const byRun = groupByRun(rows);
        const graded = groupByRun(results);
        return safe(
          history
            .map((r): RunSummary => {
              const estimated = !(r.at instanceof Date);
              const trials = byRun.get(r._id) ?? [];
              const history = graded.get(r._id) ?? [];
              const at = estimated ? history.at(-1)?.at : r.at;
              const latest = latestComplete(
                history,
                trials.map((t) => t._id),
              );
              return {
                id: r._id,
                date: at?.toISOString() ?? null,
                estimated,
                model: r.model,
                live: r.live,
                repeat: r.repeat,
                revision: r.revision,
                agentDirty: r.agentDirty,
                suites: [...new Set(r.cases.map((c) => c.suite))],
                planned: r.repeat * r.cases.length,
                count: trials.length,
                cases: r.cases,
                version: r.version,
                trials,
                batch: batchesOf([...latest.values()])[0],
              };
            })
            .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")),
        );
      }),
    );
    api.get(routes + "/jobs", async () => ({ job: jobs.current() }));
    api.post(routes + "/jobs", async (req, reply) => {
      const task = jobRequest.parse(req.body);
      if (
        task.action === "regrade" &&
        (!(await runs.findOne({ _id: task.run }, { projection: { _id: 1 } })) ||
          !(await trials.findOne(
            { run: task.run },
            { projection: { _id: 1 } },
          )))
      )
        throw unknown();
      return reply.code(202).send(jobs.start(task));
    });
    api.get(routes + "/:run", (req) => {
      const { run } = runId.parse(req.params);
      return timed("workflows.evals.read", { "eval.run": run }, async () => {
        const [metadata, rows, results] = await Promise.all([
          runs.findOne({ _id: run }),
          trials
            .aggregate<TrialSummary>([
              { $match: { run } },
              { $project: trialFields },
            ])
            .toArray(),
          grades.find({ run }).sort({ at: -1 }).toArray(),
        ]);
        if (!metadata) throw unknown();
        return safe({
          run: {
            ...metadata,
            at: metadata.at instanceof Date ? metadata.at.toISOString() : null,
          },
          trials: rows,
          batches: batchesOf(results),
        } satisfies Detail);
      });
    });
    api.get(routes + "/:run/trials/:trial", (req) => {
      const { run, trial } = runId
        .extend({ trial: z.uuid() })
        .parse(req.params);
      return timed(
        "workflows.evals.evidence",
        { "eval.run": run, "eval.trial": trial },
        async () => {
          const sample = await trials.findOne({ run, _id: trial });
          if (!sample) throw unknown();
          return safe(sample);
        },
      );
    });
    api.addHook("preClose", async () => jobs.close());
  });
}
