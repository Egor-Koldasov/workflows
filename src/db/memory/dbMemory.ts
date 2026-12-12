import {
  LlmLoopContentStorage,
  LlmLoopStatusStorage,
} from "../../design/storage.ts";
import { traceError } from "../../monitoring/traceError.ts";

type ItemsListener = LlmLoopContentStorage.ApiItemsListener<unknown>;

export class MemoryContentStorage
  implements LlmLoopContentStorage.ContentStorageAdapter
{
  apiItems: Map<string, unknown[]> = new Map();
  private readonly listeners = new Map<string, Set<ItemsListener>>();

  onApiItemsAppended<ApiItemData>(
    threadId: string,
    listener: LlmLoopContentStorage.ApiItemsListener<ApiItemData>,
  ) {
    const listeners = this.listeners.get(threadId) ?? new Set<ItemsListener>();
    this.listeners.set(threadId, listeners);
    const notify: ItemsListener = async (items) => {
      try {
        await (listener as ItemsListener)(items);
      } catch (error) {
        traceError(error);
      }
    };
    listeners.add(notify);
    return () => {
      if (listeners.delete(notify) && !listeners.size) {
        this.listeners.delete(threadId);
      }
    };
  }

  async getApiItems<ApiItemData>(
    threadId: string,
  ): Promise<LlmLoopContentStorage.LlmProviderApiItem<ApiItemData>[]> {
    return [
      ...(this.apiItems.get(threadId) ?? []),
    ] as LlmLoopContentStorage.LlmProviderApiItem<ApiItemData>[];
  }
  async appendApiItems<ApiItemData>(
    threadId: string,
    apiItems: LlmLoopContentStorage.LlmProviderApiItem<ApiItemData>[],
  ): Promise<void> {
    if (!this.apiItems.has(threadId)) {
      this.apiItems.set(threadId, []);
    }
    const threadApiItems = this.apiItems.get(threadId)!;
    threadApiItems.push(...apiItems);

    if (!apiItems.length) return;
    const listeners = this.listeners.get(threadId);
    if (listeners) {
      for (const notify of [...listeners]) notify(apiItems);
    }
  }
}

export class MemoryStatusStorage
  implements LlmLoopStatusStorage.StatusStorageAdapter
{
  data: Map<string, LlmLoopStatusStorage.ThreadStatusData> = new Map();
  initThread(threadId: string) {
    if (!this.data.has(threadId)) {
      this.data.set(threadId, {
        id: threadId,
        userId: threadId,
        userMessageQueue: [],
        llmExecutionStatus: {
          lastStarted: 0,
          lastEnded: 0,
          lastResult: LlmLoopStatusStorage.ExecutionResult.Finished,
        },
        lastSystemPrompt: [""],
        currentSystemPrompt: [""],
        lease: {},
      });
    }
  }
  getThread(threadId: string) {
    this.initThread(threadId);
    return this.data.get(threadId)!;
  }
  leaseMainThread = async (userId: string) => userId;
  runPendingUserMessages = async (
    threadId: string,
  ): Promise<
    LlmLoopStatusStorage.QueueItem<LlmLoopStatusStorage.UserMessage>[]
  > => {
    const thread = this.getThread(threadId);
    return thread.userMessageQueue;
  };
  confirmRunningMessages = async (
    threadId: string,
    runningMessages: LlmLoopStatusStorage.QueueItem<LlmLoopStatusStorage.UserMessage>[],
  ): Promise<void> => {
    const thread = this.getThread(threadId);
    thread.userMessageQueue = thread.userMessageQueue.filter(
      (qItem) =>
        !runningMessages.find((runningQItem) => runningQItem.id === qItem.id),
    );
  };
  getLastSystemPrompt = async (threadId: string): Promise<string[]> => {
    const thread = this.getThread(threadId);
    return thread.lastSystemPrompt;
  };
  getCurrentSystemPrompt = async (threadId: string): Promise<string[]> => {
    const thread = this.getThread(threadId);
    return thread.currentSystemPrompt;
  };
  getExecutionStatus = async (
    threadId: string,
  ): Promise<LlmLoopStatusStorage.ThreadExecutionStatus> => {
    const thread = this.getThread(threadId);
    return thread.llmExecutionStatus;
  };
  markStarted = (threadId: string): void => {
    const thread = this.getThread(threadId);
    thread.llmExecutionStatus.lastStarted = Date.now();
  };
  markEnded = (
    threadId: string,
    executionResult: LlmLoopStatusStorage.ExecutionResult,
  ): void => {
    const thread = this.getThread(threadId);
    thread.llmExecutionStatus.lastEnded = Date.now();
    thread.llmExecutionStatus.lastResult = executionResult;
  };
}
