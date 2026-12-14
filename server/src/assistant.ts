import { LlmLoop } from "../../core/src/design/agent.ts";
import { timeTool } from "../../core/src/tools/timeTool.ts";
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
import { deviceToolNames, deviceTools } from "./deviceTools.ts";

type Provider = Pick<OpenaiAdapter, "storageAdapter" | "executeLlmRequest">;

function text(message: Content.LlmItemMessage) {
  return message.content
    .map((part) => part.text)
    .filter(Boolean)
    .join("\n");
}

export class Assistant {
  private jobs = new Set<Promise<void>>();

  constructor(
    private store: MongoLoopStorage,
    private provider: Provider,
    private readonly userId: string,
    readonly devices?: Devices,
  ) {}

  // The core's leaseMainThread maps each user to the same key for life.
  async read(technical = false): Promise<Thread> {
    const row = await this.store.threads.findOne({ _id: this.userId });
    const items = row?.items ?? [];
    const queue = row?.queue ?? [];
    // Before the first response, show the model configured by OpenaiAdapter.
    let model = "gpt-6.3-astra";
    const tools = new Set<string>();
    const entries: Entry[] = [];
    const calls = new Map<string, Extract<Entry, { role: "tool" }>>();
    for (const item of items) {
      if (item.model) model = item.model;
      const part = this.provider.storageAdapter.apiItemToLlmChatItem(
        item as Content.LlmProviderApiItem<OpenaiResponsesApiItem>,
      );
      switch (part.type) {
        case Content.LlmChatItemType.ToolDefinition:
          if (!deviceToolNames.includes(part.name)) tools.add(part.name);
          break;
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
          if (call) call.output = String(part.output);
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
    return {
      revision: row?.revision ?? 0,
      status:
        row?.lease || queue.length
          ? "running"
          : row?.execution.lastResult === Status.ExecutionResult.Error
            ? "failed"
            : "idle",
      entries,
      setup: {
        model,
        tools: [
          ...(tools.size ? tools : [timeTool[0].name]),
          ...(this.devices ? deviceToolNames : []),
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

  private wake() {
    const job = this.drain()
      .catch(() => console.error("Assistant turn failed"))
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
  }

  private async drain() {
    const execute = (storage: TurnStorage) =>
      LlmLoop.wakeUp(this.userId, {
        ...storage,
        ...(this.devices
          ? deviceTools(this.devices, this.provider)
          : { apiProvider: this.provider }),
      });
    while (await this.store.runNext(this.userId, execute)) {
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
        $set: { "execution.lastResult": Status.ExecutionResult.Error },
        $inc: { revision: 1 },
        $currentDate: { updatedAt: true },
      },
    );
    this.wake();
  }

  async stop() {
    await Promise.all(this.jobs);
  }
}
