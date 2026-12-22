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
import type { Journal, RecordEntry, Input, Head } from "./journal.ts";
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
    await this.options.store.enqueue(owner, input);
    this.options.notify(owner);
    this.wake(owner);
  }
  async recover() {
    for (const owner of await this.options.store.pending()) this.wake(owner);
  }
  private wake(owner: string) {
    if (this.closing || this.jobs.has(owner)) return;
    const job = this.drain(owner)
      .catch(() => {
        event("workflows.worker.failed", "Worker failed", { owner });
      })
      .finally(async () => {
        this.jobs.delete(owner);
        // Cover a send racing the last empty claim. Recovery also polls the queue.
        if (!this.closing && this.ready()) {
          const head = await this.options.store.heads
            .findOne(
              {
                _id: owner,
                lease: { $exists: false },
                paused: { $ne: true },
                "queue.0": { $exists: true },
              },
              { projection: { _id: 1 } },
            )
            .catch(() => null);
          if (head) this.wake(owner);
        }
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
    for (const task of this.live.values()) task.controller.abort();
    await Promise.allSettled(this.jobs.values());
  }
  private async drain(owner: string) {
    const { store } = this.options;
    await this.options.prepare?.();
    if (!this.ready()) this.options.notify(owner);
    while (!this.closing && this.ready()) {
      const turn = randomUUID();
      const head = await store.claim(owner, turn);
      if (!head) return;
      await timed(
        "workflows.turn",
        { "workflows.user": owner, "workflows.turn": turn },
        () => this.run(head, turn),
      );
    }
  }
  private async run(head: Head, turn: string) {
    const {
      store,
      root,
      devices,
      generate,
      notify,
      budget = 100000,
    } = this.options;
    const owner = head._id;
    const controller = new AbortController();
    const { signal } = controller;
    const state = { turn, controller, draft: "" };
    const renewal = setInterval(
      () => void store.renew(owner, turn).catch(() => controller.abort()),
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
          // still need a model step. Shutdown preserves all undispatched work.
          if (signal.aborted)
            restore = this.closing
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
      status = signal.aborted ? "stopped" : "failed";
      if (
        !this.closing &&
        !submitting.length &&
        !records.some((r) => r.turn === turn && r.kind === "input")
      )
        paused = true;
      if ((!signal.aborted || this.closing) && error instanceof AccessProblem) {
        // Restore the wake-up after a completed tool without replaying it.
        restore = submitting.length
          ? submitting
          : continuation
            ? [continuation]
            : [];
        paused = error.pause;
        problem = error.message;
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
        error: error instanceof Error ? error.message : "Failure",
        partial: state.draft,
      });
      await closeOpen();
    } finally {
      clearInterval(renewal);
      this.live.delete(owner);
      await store.release(owner, turn, status, problem, restore, paused);
      notify(owner);
    }
  }
}
