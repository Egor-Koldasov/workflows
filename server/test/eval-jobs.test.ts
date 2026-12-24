import assert from "node:assert/strict";
import { ChildProcess, fork, type ForkOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { EvalJobs, jobRequest } from "../src/eval-jobs.ts";
import { testMongo } from "./mongo.ts";

const offline = () => ({
  id: randomUUID(),
  action: "run" as const,
  suite: "prefix" as const,
  repeat: 1,
  live: false,
});
const live = () => ({
  ...offline(),
  suite: "ranking" as const,
  live: true,
  confirmLive: true,
});

function fixture() {
  const launches: {
    file: URL;
    args: string[];
    options: ForkOptions;
    child: ChildProcess;
  }[] = [];
  const jobs = new EvalJobs((file, args, options) => {
    const child = new ChildProcess();
    Object.defineProperty(child, "connected", { value: true });
    child.disconnect = () => child.emit("exit", null, "SIGTERM");
    launches.push({ file, args, options, child });
    return child;
  });
  return { jobs, launches };
}

test("eval jobs reject invalid input before spawn, including unconfirmed spend", () => {
  const { jobs, launches } = fixture();
  for (const request of [
    { ...offline(), suite: "prefix --live" },
    { ...offline(), suite: "visibility" },
    { ...offline(), suite: "all" },
    { ...offline(), args: ["--live"] },
    { ...offline(), repeat: 1.1 },
    { ...offline(), repeat: 0 },
    { ...offline(), repeat: 4 },
    { ...live(), confirmLive: "true" },
    { ...live(), confirmLive: false },
    { ...live(), confirmLive: undefined },
    { action: "regrade", id: randomUUID(), run: "--live" },
    { action: "regrade", id: randomUUID(), run: randomUUID(), live: true },
  ]) {
    assert.equal(jobRequest.safeParse(request).success, false);
    assert.throws(() => jobs.start(request as ReturnType<typeof offline>));
  }
  assert.equal(launches.length, 0);
});

test("eval runner reports committed progress, enforces one child and deduplicates retries", async () => {
  const { jobs, launches } = fixture();
  assert.equal(jobs.current(), null);
  const request = offline();
  const job = jobs.start(request);
  assert.equal(job.status, "running");
  assert.equal(job.live, false);
  assert.deepEqual(jobs.start(request), job);
  assert.throws(() => jobs.start(live()), { statusCode: 409 });
  assert.throws(() => jobs.start({ ...request, repeat: 2 }), {
    statusCode: 409,
  });
  assert.equal(launches.length, 1);
  const { child, file, args, options } = launches[0];
  assert.equal(file.href, new URL("../evals/run.ts", import.meta.url).href);
  assert.deepEqual(args, ["run", "--suite", "prefix", "--repeat", "1"]);
  assert.deepEqual(options.execArgv, ["--import", "tsx"]);
  assert.deepEqual(options.stdio, ["ignore", "ignore", "ignore", "ipc"]);
  const progress = {
    run: randomUUID(),
    batch: randomUUID(),
    total: 1,
    done: 0,
  };
  child.emit("message", progress);
  assert.equal(jobs.current()?.run, progress.run);
  assert.equal(jobs.current()?.total, 1);
  child.emit("message", { ...progress, done: 1 });
  child.emit("close", 0, null);
  assert.equal(jobs.current()?.status, "completed");
  assert.equal(jobs.current()?.done, 1);
  assert.equal(jobs.current()?.batch, progress.batch);
  jobs.start({ ...live(), repeat: 3 });
  assert.deepEqual(launches[1].args, [
    "run",
    "--suite",
    "ranking",
    "--repeat",
    "3",
    "--live",
  ]);
  assert.equal(jobs.start(request).status, "completed");
  assert.equal(jobs.current()?.status, "running");
  assert.equal(launches.length, 2);
  await jobs.close();
  assert.equal(jobs.current()?.status, "failed");
  assert.throws(() => jobs.start(offline()), { statusCode: 409 });
});

test("regrade is bound to one run, never reports incomplete progress as successful", () => {
  const { jobs, launches } = fixture();
  const run = randomUUID();
  jobs.start({ id: randomUUID(), action: "regrade", run });
  const { child, args } = launches[0];
  assert.deepEqual(args, ["regrade", run]);
  const progress = { run, batch: randomUUID(), total: 2, done: 1 };
  child.emit("message", progress);
  child.emit("message", { ...progress, run: randomUUID(), done: 2 });
  child.emit("message", { ...progress, done: 2, error: "secret" });
  child.emit("close", 0, null);
  assert.equal(jobs.current()?.status, "failed");
  assert.equal(jobs.current()?.run, run);
  assert.equal(jobs.current()?.done, 1);
  assert.doesNotMatch(JSON.stringify(jobs.current()), /secret/);
});

test("spawn and process failures release the slot and do not expose private details", () => {
  const unavailable = new EvalJobs(() => {
    throw Error("secret");
  });
  assert.equal(unavailable.start(offline()).status, "failed");
  assert.doesNotMatch(JSON.stringify(unavailable.current()), /secret/);
  const { jobs, launches } = fixture();
  jobs.start(offline());
  launches[0].child.emit("error", Error("secret"));
  launches[0].child.emit("close", -1, null);
  assert.equal(jobs.current()?.status, "failed");
  assert.doesNotMatch(JSON.stringify(jobs.current()), /secret/);
  jobs.start(offline());
  launches[1].child.emit("close", 1, null);
  assert.equal(jobs.current()?.status, "failed");
});

test(
  "offline CLI reports saved trials and a separate regrade batch via IPC",
  { skip: !!process.env.TEST_MONGODB_URI },
  async (t) => {
    const local = await testMongo();
    const jobs = new EvalJobs((file, args, options) =>
      fork(file, args, {
        ...options,
        env: {
          PATH: process.env.PATH,
          MONGODB_URI: local.uri,
          MONGODB_DB: "eval_test",
          OTEL_SDK_DISABLED: "true",
        },
      }),
    );
    t.after(async () => {
      await jobs.close();
      await local.close();
    });
    const result = async () => {
      for (let i = 0; i < 400 && jobs.current()?.status === "running"; i++)
        await delay(50);
      const job = jobs.current()!;
      assert.equal(job.status, "completed");
      assert.equal(job.done, 2);
      assert.equal(job.total, 2);
      assert.ok(job.batch);
      return job;
    };
    jobs.start({ ...offline(), repeat: 2 });
    const first = await result();
    assert.ok(first.run);
    jobs.start({ id: randomUUID(), action: "regrade", run: first.run });
    const second = await result();
    assert.equal(second.run, first.run);
    assert.notEqual(second.batch, first.batch);
    jobs.start({ ...offline(), repeat: 3 });
    await jobs.close();
    assert.equal(jobs.current()?.status, "failed");
  },
);
