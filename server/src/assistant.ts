import { testPrefix, threadKey, testID } from "./user.ts";
import { duringTurn } from "./turn.ts";
import { randomUUID } from "node:crypto";
import { LlmLoop } from "../../core/src/design/agent.ts";
import {
  LlmLoopContentStorage as Content,
  LlmLoopStatusStorage as Status,
} from "../../core/src/design/storage.ts";
import type {
  MongoLoopStorage,
  TurnStorage,
} from "../../core/src/db/mongodb/mongo-storage.ts";
import type {
  OpenaiAdapter,
  OpenaiResponsesApiItem,
} from "../../core/src/providers/OpenaiAdapter.ts";
import type { Entry, SendMessage, Thread } from "./contract.ts";
import type { Devices } from "./devices.ts";
import { History } from "./history.ts";
import { deviceCatalog, deviceTools } from "./deviceTools.ts";

type Provider = Pick<OpenaiAdapter, "storageAdapter" | "executeLlmRequest">;

function text(message: Content.LlmItemMessage) {
  return message.content
    .map((part) => part.text)
    .filter(Boolean)
    .join("\n");
}

export class Assistant {
  private jobs = new Set<Promise<void>>();
  private active?: { id: string; controller: AbortController };
  private problem?: string;
  private stopped = false;
  private authRejected = false;

  constructor(
    private store: MongoLoopStorage,
    private provider: Provider,
    private readonly userId: string,
    readonly devices?: Devices,
    private readonly authReady: () => boolean = () => true,
  ) {}

  private history() {
    return new History(this.store.threads.db, this.userId);
  }

  // Keep status, job sets and cancellation handles per identity. Only the
  // root assistant owns test users. Provider and device connections are shared.
  private tests = new Map<string, Assistant>();
  forUser(user: string | null) {
    const key = threadKey(user, this.userId);
    if (key === this.userId) return this;
    let worker = this.tests.get(key);
    if (!worker) {
      worker = new Assistant(
        this.store,
        this.provider,
        key,
        this.devices,
        this.authReady,
      );
      this.tests.set(key, worker);
    }
    return worker;
  }

  async recoverAll() {
    await this.recover();
    // Only the reserved web test namespace participates. Leave unrelated
    // threads alone, and resume queued work even with no browser connected.
    const rows = await this.store.threads
      .find(
        {
          _id: { $regex: "^" + testPrefix },
          $or: [
            { "queue.0": { $exists: true } },
            { "lease.expiresAt": { $lte: new Date() } },
          ],
        },
        { projection: { _id: 1 } },
      )
      .toArray();
    for (const { _id } of rows) {
      const user = _id.slice(testPrefix.length);
      if (testID.test(user) && threadKey(user, this.userId) === _id)
        await this.forUser(user).recover();
    }
  }

  // The core's leaseMainThread maps each user to the same key for life.
  async read(technical = false): Promise<Thread> {
    const row = await this.store.threads.findOne({ _id: this.userId });
    const items = await this.history().load(row?.items ?? [], technical);
    const queue = row?.queue ?? [];
    // Before the first response, show the model configured by OpenaiAdapter.
    let model = "gpt-6.3-astra";
    const entries: Entry[] = [];
    const calls = new Map<string, Extract<Entry, { role: "tool" }>>();
    for (const item of items) {
      if (item.model) model = item.model;
      const part = this.provider.storageAdapter.apiItemToLlmChatItem(
        item as Content.LlmProviderApiItem<OpenaiResponsesApiItem>,
      );
      switch (part.type) {
        case Content.LlmChatItemType.Message:
          if (part.role !== Content.LlmChatItemRole.Developer) {
            entries.push({ id: part.id, role: part.role, text: text(part) });
          }
          break;
        case Content.LlmChatItemType.ToolCall: {
          const call = {
            id: part.id,
            role: "tool" as const,
            name: part.name,
            input: part.params,
          };
          calls.set(part.callId, call);
          entries.push(call);
          break;
        }
        case Content.LlmChatItemType.ToolCallResult: {
          const call = calls.get(part.callId);
          if (call)
            call.output = Array.isArray(part.output)
              ? part.output
                  .map((p) =>
                    p.type === "input_text" ? p.text : "[Image in JSON view]",
                  )
                  .join("\n")
              : String(part.output);
          break;
        }
      }
    }
    for (const pending of queue) {
      entries.push({
        id: pending.id,
        role: "user",
        text: text(pending.data.message),
        queued: true,
      });
    }
    const problem =
      queue.length && !this.authReady()
        ? "Model access has expired. Your messages are still queued. Refresh access and restart the API."
        : this.problem;
    const failed =
      !!problem || row?.execution.lastResult === Status.ExecutionResult.Error;
    return {
      revision: row?.revision ?? 0,
      ...(row?.lease && this.active ? { activeId: this.active.id } : {}),
      ...(problem ? { problem } : {}),
      status: row?.lease
        ? "running"
        : problem
          ? "failed"
          : queue.length
            ? "running"
            : this.stopped
              ? "stopped"
              : failed
                ? "failed"
                : "idle",
      entries,
      setup: {
        model,
        tools: [
          ...LlmLoop.baseTools().map(([definition]) => definition.name),
          ...deviceCatalog(
            this.devices?.target(),
            items as Content.LlmProviderApiItem<OpenaiResponsesApiItem>[],
          ).definitions.map((t) => t.name),
        ],
      },
      ...(technical && { raw: { items, queue } }),
    };
  }

  async send(message: SendMessage) {
    await this.store.enqueue(this.userId, "Assistant", {
      id: message.id,
      status: Status.QueueItemStatus.Queued,
      data: {
        timing: Status.UserMessageTiming.IdleResponse,
        message: {
          id: message.id,
          role: Content.LlmChatItemRole.User,
          type: Content.LlmChatItemType.Message,
          content: [
            { type: Content.LlmMessageContentType.Text, text: message.text },
          ],
        },
      },
    });
    this.wake();
  }

  cancel(activeId: string) {
    if (this.active?.id !== activeId) return false;
    this.active.controller.abort();
    return true;
  }

  private wake() {
    if (this.authRejected || !this.authReady()) return;
    const job = this.drain()
      .catch(() => {
        this.problem =
          "Assistant worker failed. Check the API and MongoDB storage limits. Unprocessed messages remain queued.";
        console.error("Assistant turn failed");
      })
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
  }

  private async drain() {
    const execute = async (storage: TurnStorage) => {
      const controller = new AbortController();
      const failed = new Error("Model request failed");
      let status: number | undefined;
      const turn = { id: randomUUID(), controller };
      this.problem = undefined;
      this.stopped = false;
      try {
        // A different Mac may connect during a long GridFS read. Bind the
        // session before the first await, even if no device is available.
        const target = this.devices?.target();
        const contentStorage = await this.history().forTurn(
          storage.contentStorage,
        );
        // Only expose Stop once the queued input is ready to start.
        this.active = turn;
        const device = deviceTools(
          target,
          this.provider,
          controller.signal,
          await contentStorage.getApiItems<OpenaiResponsesApiItem>(this.userId),
        );
        const { signal } = controller;
        const { statusStorage } = storage;
        const apiProvider: Provider = {
          storageAdapter: device.apiProvider.storageAdapter,
          executeLlmRequest: async (prefix, input) => {
            signal.throwIfAborted();
            // The loop snapshots input before executing tools. Read any
            // subsequent messages under this same lease at the model boundary.
            if (
              input.some(
                (item) => item.providerApiData.type === "function_call_output",
              )
            ) {
              const pending = await storage.queued();
              signal.throwIfAborted();
              if (pending.length) {
                const extra =
                  this.provider.storageAdapter.buildApiItemsFromAssembledInput({
                    system: {
                      type: LlmLoop.InputPrefixType.Continuation,
                      systemPromptUpdates: [],
                      addedToolDefinitions: [],
                      toolResults: [],
                    },
                    user: {
                      messages: pending.map((item) => item.data.message),
                    },
                  });
                await contentStorage.appendApiItems(this.userId, extra);
                if (signal.aborted) {
                  await storage.requeueRejected(extra.map((item) => item.id));
                  signal.throwIfAborted();
                }
                input = [...input, ...extra];
              }
            }
            signal.throwIfAborted();
            try {
              return await duringTurn(signal, () =>
                device.apiProvider.executeLlmRequest(prefix, input),
              );
            } catch (error) {
              const code = (error as { status?: number })?.status;
              if (typeof code === "number") status = code;
              if (
                (error as { code?: string })?.code ===
                  "context_length_exceeded" ||
                (error instanceof Error &&
                  /context (window|length)|context_length_exceeded/i.test(
                    error.message,
                  ))
              ) {
                this.problem =
                  "Model context limit reached. History is intact. Automatic compaction is not available.";
              }
              if (code === 401 || code === 403) {
                this.authRejected = true;
                this.problem =
                  "Model access was refused. Refresh access and restart the API. Unanswered messages are still queued.";
                await storage.requeueRejected(input.map((item) => item.id));
              }
              throw error;
            }
          },
        };
        await LlmLoop.wakeUp(
          { tools: [...LlmLoop.baseTools(), ...device.tools] },
          {
            contentStorage,
            apiProvider,
            statusStorage: {
              ...statusStorage,
              // A stop at the tool boundary retains its result, but skips the
              // next request. Discard a response that races cancellation.
              markStarted(id) {
                signal.throwIfAborted();
                statusStorage.markStarted(id);
              },
              markEnded: (id, result) => {
                signal.throwIfAborted();
                statusStorage.markEnded(id, result);
                // The generic loop would log the entire private prefix on a
                // failed call. Finish the turn here with a safe status instead.
                if (result === Status.ExecutionResult.Error) throw failed;
              },
            },
          },
          this.userId,
        );
      } catch (e) {
        if (e === failed) {
          console.error("Model request failed", status ?? "unavailable");
          if (!this.problem && status)
            this.problem =
              "Model request failed (HTTP " +
              status +
              "). Your message was saved.";
          return;
        }
        if (!controller.signal.aborted || e !== controller.signal.reason)
          throw e;
        storage.statusStorage.markEnded(
          this.userId,
          Status.ExecutionResult.Finished,
        );
      } finally {
        if (this.active === turn) {
          this.active = undefined;
          this.stopped = controller.signal.aborted;
        }
      }
    };
    while (
      !this.authRejected &&
      this.authReady() &&
      (await this.store.runNext(this.userId, execute))
    ) {
      // Check once more after releasing the lease for concurrent arrivals.
    }
  }

  async recover() {
    // The adapter's global recovery also touches unrelated and legacy threads.
    // Only release an expired lease belonging to this assistant.
    await this.store.threads.updateOne(
      { _id: this.userId, "lease.expiresAt": { $lte: new Date() } },
      {
        $unset: { lease: "" },
        $set: {
          "execution.lastResult": Status.ExecutionResult.Error,
          "execution.lastEnded": Date.now(),
        },
        $inc: { revision: 1 },
        $currentDate: { updatedAt: true },
      },
    );
    this.wake();
  }

  async stop() {
    await Promise.all([
      ...this.jobs,
      ...Array.from(this.tests.values(), (worker) => worker.stop()),
    ]);
  }
}
