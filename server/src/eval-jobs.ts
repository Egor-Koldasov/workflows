import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { z } from "zod";
import { begin, event, link } from "../../core/src/telemetry.ts";

export const jobRequest = z.discriminatedUnion("action", [
  z
    .strictObject({
      id: z.uuid(),
      action: z.literal("run"),
      suite: z.enum(["all", "prefix", "ranking", "visibility"]),
      repeat: z.int().min(1).max(3),
      live: z.boolean(),
      confirmLive: z.boolean().optional(),
    })
    .refine((r) => (r.live ? r.confirmLive === true : r.suite === "prefix")),
  z.strictObject({ id: z.uuid(), action: z.literal("regrade"), run: z.uuid() }),
]);
type Request = z.infer<typeof jobRequest>;
export type Job = {
  id: string;
  action: Request["action"];
  status: "running" | "completed" | "failed";
  started: string;
  run?: string;
  batch?: string;
  done: number;
  total?: number;
  error?: string;
  live?: boolean;
};
const progress = z.strictObject({
  run: z.uuid(),
  batch: z.uuid(),
  total: z.int().positive(),
  done: z.int().nonnegative(),
});
type Launch = (file: URL, args: string[], options: ForkOptions) => ChildProcess;
const conflict = () =>
  Object.assign(Error("Evaluation job conflict"), { statusCode: 409 });

export class EvalJobs {
  private requests = new Map<string, { args: string[]; job: Job }>();
  private latest: Job | null = null;
  private active?: { child: ChildProcess; closed: Promise<void> };
  private closing = false;

  constructor(private launch: Launch = fork) {}

  current() {
    return this.latest && { ...this.latest };
  }

  start(request: Request): Job {
    const r = jobRequest.parse(request);
    const args =
      r.action === "regrade"
        ? ["regrade", r.run]
        : [
            "run",
            "--suite",
            r.suite,
            "--repeat",
            String(r.repeat),
            ...(r.live ? ["--live"] : []),
          ];
    const prior = this.requests.get(r.id);
    if (prior) {
      if (args.join(" ") !== prior.args.join(" ")) throw conflict();
      event(
        "workflows.eval.job.duplicate",
        "Returned previously accepted job",
        prior.job,
      );
      return { ...prior.job };
    }
    if (this.active || this.closing) throw conflict();
    const job: Job = {
      id: r.id,
      action: r.action,
      status: "running",
      started: new Date().toISOString(),
      done: 0,
      ...(r.action === "run" ? { live: r.live } : { run: r.run }),
    };
    this.latest = job;
    this.requests.set(r.id, { args, job });
    const op = begin("workflows.eval.job", { "eval.job": job.id });
    function finish(error?: string) {
      job.status = error ? "failed" : "completed";
      if (error) job.error = error;
      op.run(() =>
        event("workflows.eval.job.finish", "Evaluation job finished", job),
      );
      op.end(!!error);
    }
    op.run(() => {
      event("workflows.eval.job.start", "Starting evaluation job", r);
      let child: ChildProcess;
      try {
        const span = link();
        child = this.launch(new URL("../evals/run.ts", import.meta.url), args, {
          cwd: new URL("../../", import.meta.url),
          execArgv: ["--import", "tsx"],
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          detached: true,
          env: {
            ...process.env,
            WORKFLOWS_EVAL_PARENT: span ? span.traceId + ":" + span.spanId : "",
          },
        });
      } catch {
        return finish("Could not start the evaluation CLI.");
      }
      let failed = false;
      child.on("error", () => {
        failed = true;
      });
      child.on("message", (message) => {
        const p = progress.safeParse(message).data;
        if (
          !p ||
          p.done < job.done ||
          p.done > p.total ||
          (job.run && job.run !== p.run) ||
          (job.batch && job.batch !== p.batch) ||
          (job.total && job.total !== p.total)
        )
          return;
        Object.assign(job, p);
        op.run(() =>
          event(
            "workflows.eval.job.progress",
            "Updated evaluation progress",
            job,
          ),
        );
      });
      const closed = new Promise<void>((resolve) => {
        const complete = (code: number | null) => {
          if (job.status !== "running") return;
          this.active = undefined;
          if (this.closing) finish("Interrupted by API shutdown.");
          else if (failed || code !== 0 || job.done !== job.total)
            finish(
              "Evaluation interrupted. Check local MongoDB and Workflows access.",
            );
          else finish();
          resolve();
        };
        child.once("close", complete);
        // Node 22 can skip "close" after the parent disconnects IPC.
        child.once("exit", (code) => {
          if (this.closing) complete(code);
        });
      });
      this.active = { child, closed };
    });
    return { ...job };
  }

  async close() {
    this.closing = true;
    if (!this.active) return;
    const { child, closed } = this.active;
    // Give the CLI a chance to remove the temporary MongoDB journal before
    // terminating its isolated process group if cleanup stalls.
    const timer = setTimeout(() => {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
    }, 5000);
    if (child.connected) child.disconnect();
    await closed;
    clearTimeout(timer);
  }
}
