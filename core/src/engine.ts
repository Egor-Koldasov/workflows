import { MongoError } from "mongodb";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LanguageModelV4ToolResultOutput as Output } from "@ai-sdk/provider";
import {
  AccessProblem,
  type Generate,
  type Call,
  type Message,
} from "./model.ts";
import {
  retryDatabase,
  type Journal,
  type RecordEntry,
  type Input,
  type Head,
} from "./journal.ts";
import {
  budgetUsed,
  compact,
  context,
  estimate,
  pendingCalls,
  settings,
} from "./context.ts";
import { Toolbox, registeredTools, user, type Device } from "./tools.ts";
import { clean, event, timed } from "./telemetry.ts";

type Options = {
  store: Journal;
  root: string;
  generate: Generate;
  ready: () => boolean;
  prepare?: () => Promise<void>;
  issue?: () => string;
  devices: (owner: string) => Device[];
  notify: (owner: string) => void;
  budget?: number;
};
export type Active = {
  turn: string;
  controller: AbortController;
  draft: string;
};
const result = (c: Call, output: Output): Message => ({
  role: "tool",
  content: [
    {
      type: "tool-result",
      toolCallId: c.toolCallId,
      toolName: c.toolName,
      output,
    },
  ],
});
const unknown: Output = {
  type: "error-text",
  value:
    "Interrupted. Outcome unknown. Inspect before proceeding. Do not repeat the action automatically.",
};
export class Engine {
  private jobs = new Map<string, Promise<void>>();
  private signaled = new Set<string>();
  private awaitingAccess = new Set<string>();
  private timers = new Map<string | null, NodeJS.Timeout>();
  private live = new Map<string, Active>();
  private closing = false;
  constructor(readonly options: Options) {}
  current(owner: string) {
    return this.live.get(owner);
  }
  ready() {
    return this.options.ready();
  }
  async send(owner: string, input: Input) {
    try {
      await this.options.store.enqueue(owner, input);
    } catch (error) {
      // A lost acknowledgement can still mean the insert committed.
      if (error instanceof MongoError) this.wake(owner);
      throw error;
    }
    this.options.notify(owner);
    this.wake(owner);
  }
  async recover(attempt = 0) {
    if (this.closing) return;
    this.cancelTimer(null);
    try {
      await timed("workflows.queue.recover", {}, async () => {
        let count = 0;
        for await (const { _id } of this.options.store.discover()) {
          if (this.closing) break;
          count++;
          this.wake(_id);
        }
        event("workflows.queue.discovered", "Startup discovery finished", {
          count,
        });
      });
    } catch {
      this.retry(null, attempt);
    }
  }
  // The auth heartbeat touches the database only when blocked work can resume.
  async refreshAccess() {
    if (this.closing) return;
    await this.options.prepare?.();
    if (this.ready()) for (const owner of this.awaitingAccess) this.wake(owner);
  }
  private cancelTimer(owner: string | null) {
    clearTimeout(this.timers.get(owner));
    this.timers.delete(owner);
  }
  private schedule(
    owner: string | null,
    delay: number,
    reason: string,
    attempt = 0,
  ) {
    if (this.closing) return;
    this.cancelTimer(owner);
    const ms = Math.min(2_147_483_647, Math.max(1, delay));
    event("workflows.queue.scheduled", "Scheduled queue wake", {
      owner,
      ms,
      reason,
      attempt,
    });
    const timer = setTimeout(() => {
      this.timers.delete(owner);
      if (owner === null) void this.recover(attempt);
      else this.wake(owner, attempt);
    }, ms);
    this.timers.set(owner, timer.unref());
  }
  private retry(owner: string | null, attempt: number) {
    this.schedule(
      owner,
      Math.min(30000, 500 * 2 ** attempt),
      "database retry",
      attempt + 1,
    );
  }
  private wake(owner: string, attempt = 0) {
    if (this.closing) return;
    this.cancelTimer(owner);
    this.awaitingAccess.delete(owner);
    if (this.jobs.has(owner)) {
      // A send may land after the worker's final read but before it exits.
      this.signaled.add(owner);
      return;
    }
    const job = timed("workflows.queue.wake", { "workflows.user": owner }, () =>
      this.drain(owner),
    )
      .catch(() => this.retry(owner, attempt))
      .finally(() => {
        this.jobs.delete(owner);
        if (this.signaled.delete(owner)) this.wake(owner);
      });
    this.jobs.set(owner, job);
  }
  async idle(owner: string) {
    while (this.jobs.has(owner)) await this.jobs.get(owner);
  }
  stop(owner: string, turn: string) {
    const worker = this.current(owner);
    if (!worker || worker.turn !== turn) return false;
    worker.controller.abort();
    event("workflows.turn.stop", "Cancellation requested", { owner, turn });
    return true;
  }
  async close() {
    this.closing = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.awaitingAccess.clear();
    for (const task of this.live.values()) task.controller.abort();
    await Promise.allSettled(this.jobs.values());
  }
  private async drain(owner: string) {
    const { store, notify } = this.options;
    await this.options.prepare?.();
    while (!this.closing) {
      const turn = randomUUID();
      const head = this.ready() ? await store.claim(owner, turn) : null;
      if (head) {
        await timed(
          "workflows.turn",
          { "workflows.user": owner, "workflows.turn": turn },
          () => this.run(head, turn),
        );
        continue;
      }
      const work = await store.work(owner);
      if (!work || this.closing) return;
      if (work.waitMs && work.waitMs > 0) {
        this.schedule(owner, work.waitMs, "lease expiry");
        return;
      }
      if (work.queued && this.ready()) continue;
      // Empty, paused or authorization-blocked sessions cannot take a new
      // lease. Mark only the observed stale turn, never a replacement.
      if (work.turn && !(await store.interrupt(owner, work.turn))) continue;
      if (work.queued) {
        this.awaitingAccess.add(owner);
        event("workflows.queue.blocked", "Queued work awaits model access", {
          owner,
        });
      }
      notify(owner);
      return;
    }
  }
  private async run(head: Head, turn: string) {
    const {
      store,
      root,
      devices,
      generate: provider,
      notify,
      budget = 100000,
    } = this.options;
    const owner = head._id;
    // The first published record has a server-generated UUID that survives
    // worker restarts and checkpoints, including in pre-existing chats.
    let sessionId = head.log.at(0);
    const generate: Generate = (request) => provider({ ...request, sessionId });
    const controller = new AbortController();
    const { signal } = controller;
    const state = { turn, controller, draft: "" };
    const renewal = setInterval(
      () =>
        void store.renew(owner, turn).catch((error) => controller.abort(error)),
      12000,
    );
    let status: Head["status"] = "idle",
      problem: string | undefined,
      restore: Input[] = [],
      submitting: Input[] = [];
    let continuation: Input | undefined;
    let records: RecordEntry[] = [],
      paused = false;
    const append = async (entry: Omit<RecordEntry, "turn" | "id">) => {
      const saved = await store.append(owner, turn, entry);
      sessionId ??= saved.id;
      if (entry.kind === "checkpoint") records = [];
      records.push(saved);
      notify(owner);
    };
    const messages = () => records.flatMap((r) => r.messages);
    const closeOpen = async () => {
      const calls = pendingCalls(messages());
      if (calls.length)
        await append({
          kind: "result",
          messages: calls.map((c) => result(c, unknown)),
        });
    };
    try {
      const box = new Toolbox(root, devices(owner));
      records = context(await store.load(head));
      await closeOpen();
      if (this.closing) controller.abort();
      signal.throwIfAborted();
      this.live.set(owner, state);
      notify(owner);

      let retried = false;
      for (let step = 0; step < 64; step++) {
        signal.throwIfAborted();
        const prompt = clean(readFileSync(join(root, "prompt.md"), "utf8"));
        if (!prompt.trim()) throw Error("Empty prompt");
        const config = settings(records, prompt, box);
        const pending: Input[] = [];
        let cost = 0;
        for (const queued of (await store.owned(owner, turn)).queue) {
          const next = queued.submitted ? 0 : estimate([user(queued.text)]);
          if (pending.length && cost + next > budget / 4) break;
          pending.push(queued);
          cost += next;
        }
        const input = pending
          .filter((p) => !p.submitted)
          .map((p) => user(p.text));
        const projected =
          budgetUsed(records) + estimate([...config.messages, ...input]);
        if (
          projected > budget * 0.8 &&
          records.some((r) => r.kind === "assistant") &&
          !retried
        ) {
          const checkpoint = await compact(
            records,
            prompt,
            box,
            generate,
            signal,
            budget,
          );
          signal.throwIfAborted();
          if (estimate([...checkpoint.messages, ...input]) > budget)
            throw Error("Context limit: checkpoint too large");
          await append(checkpoint);
          retried = true;
        } else {
          if (projected > budget)
            throw Error("Context limit: context exceeds budget");
          if (config.messages.length)
            await append({ kind: "config", ...config });
        }

        if (pending.length) {
          signal.throwIfAborted();
          await append({ kind: "input", inputs: pending, messages: input });
          submitting.push(...pending);
          // Stop cancels the claimed work. Follow-ups arriving after the claim
          // still need a model step. Infrastructure failures cancel no inputs.
          if (signal.aborted)
            restore =
              this.closing || signal.reason instanceof MongoError
                ? submitting
                : submitting.filter(
                    (item) =>
                      !head.queue.some((original) => original.id === item.id),
                  );
        }
        signal.throwIfAborted();
        const history = messages();
        let answer;
        try {
          answer = await generate({
            prompt: history,
            tools: registeredTools(history),
            purpose: "answer",
            signal,
            delta: (chunk) => {
              state.draft += chunk;
              notify(owner);
            },
          });
        } catch (e) {
          if (
            (e as { statusCode?: number }).statusCode === 400 &&
            /context.{0,20}(?:length|window|limit)/i.test(String(e)) &&
            !retried &&
            records.some((r) => r.kind === "assistant")
          ) {
            const checkpoint = await compact(
              records,
              prompt,
              box,
              generate,
              signal,
              budget,
            );
            await append(checkpoint);
            retried = true;
            state.draft = "";
            continue;
          }
          throw e;
        }
        signal.throwIfAborted();
        retried = false;
        continuation = submitting.at(-1) ?? continuation;
        submitting = [];
        state.draft = "";
        const calls = answer.calls;
        if (new Set(calls.map((c) => c.toolCallId)).size !== calls.length)
          throw Error("Duplicate call ID");
        await append({
          kind: "assistant",
          usage: answer.usage,
          finish: answer.finish,
          messages: [{ role: "assistant", content: answer.parts }],
        });
        if (!calls.length) return;
        for (const call of calls) {
          signal.throwIfAborted();
          await store.owned(owner, turn);
          const output: Output =
            JSON.stringify(clean(call)) !== JSON.stringify(call)
              ? {
                  type: "error-text",
                  value: "Sensitive arguments omitted. Nothing dispatched.",
                }
              : await box.execute(call, signal);
          await append({ kind: "result", messages: [result(call, output)] });
        }
      }
      throw Error("Turn step limit reached");
    } catch (error) {
      const code = (error as { statusCode?: number })?.statusCode;
      const databaseError =
        error instanceof MongoError || signal.reason instanceof MongoError;
      status = signal.aborted && !databaseError ? "stopped" : "failed";
      if (
        !this.closing &&
        !submitting.length &&
        !records.some((r) => r.turn === turn && r.kind === "input")
      )
        paused = true;
      if (
        (!signal.aborted || this.closing || databaseError) &&
        error instanceof AccessProblem
      ) {
        // Restore the wake-up after a completed tool without replaying it.
        restore = submitting.length
          ? submitting
          : continuation
            ? [continuation]
            : [];
        paused = error.pause;
        problem = error.message;
      } else if (databaseError) {
        problem =
          "Database connection interrupted. Pending messages will resume automatically.";
      } else if (!signal.aborted) {
        problem = /context limit|compaction|context_length_exceeded/i.test(
          String(error),
        )
          ? "Context could not be compacted. The last complete context is intact."
          : "Turn interrupted. Check telemetry before continuing. Completed actions are not replayed.";
      }
      event("workflows.turn.interrupted", "Turn interrupted", {
        status,
        problem,
        code,
        error: databaseError
          ? "Database failure"
          : error instanceof Error
            ? error.message
            : "Failure",
        partial: state.draft,
      });
      if (databaseError) {
        // Retry the queue, never the failed operation or an admitted turn.
        paused = false;
        throw Error("Database operation interrupted");
      }
      await closeOpen();
    } finally {
      clearInterval(renewal);
      this.live.delete(owner);
      try {
        // Success unsets this turn's lease. Even if the acknowledgement is
        // lost, the same release cannot restore its inputs a second time.
        await retryDatabase("release", () =>
          store.release(owner, turn, status, problem, restore, paused),
        );
      } finally {
        notify(owner);
      }
    }
  }
}
