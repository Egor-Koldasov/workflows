/**
 * An architecture for an infinite-single-threaded agent.
 */

import { traceError } from "../monitoring/traceError.ts";
import { timeTool } from "../tools/timeTool.ts";
import { LlmLoopContentStorage, LlmLoopStatusStorage } from "./storage.ts";
import { LlmLoopTools } from "./tools.ts";

class NotImplemented extends Error {
  message = "Not implemented";
}

export namespace LlmLoopProvider {
  export type ProviderAdapter<ApiResponse, ApiItemData> = {
    storageAdapter: LlmLoopContentStorage.ProviderStorageAdapter<
      ApiResponse,
      ApiItemData
    >;
    executeLlmRequest: (
      prefix: LlmLoopContentStorage.LlmProviderApiItem<ApiItemData>[],
      postfix: LlmLoopContentStorage.LlmProviderApiItem<ApiItemData>[],
    ) => Promise<ApiResponse>;
  };
}

export namespace LlmLoopProviderIo {
  // # Types
  export type ToolCall = {
    callId: string;
    name: string;
    arguments: unknown;
  };
  export type Output = {
    getToolCalls: () => ToolCall[];
    isFinalMessage: () => boolean;
    getMessages: () => unknown[];
  };
  export type Snapshot = {
    getLastOutput: () => Output;
  };
  export type ProviderIoAdapter = {
    loadSnapshot: (messages: unknown[]) => Snapshot;
  };
}

export namespace LlmLoop {
  // # Types

  type ToolCallResult = {
    callId: string;
    output: unknown;
  };

  type InputUser = {
    messages: LlmLoopContentStorage.LlmItemMessage[];
  };

  export enum InputPrefixType {
    Reset,
    Continuation,
  }

  type InputSystemReset = {
    type: InputPrefixType.Reset;
    systemPrompt: string[];
    addedToolDefinitions: LlmLoopTools.ToolDefinition[];
  };

  type InputSystemContinuation = {
    type: InputPrefixType.Continuation;
    systemPromptUpdates: string[];
    toolResults: ToolCallResult[];
    addedToolDefinitions: LlmLoopTools.ToolDefinition[];
  };

  type InputSystem = InputSystemReset | InputSystemContinuation;

  export type AssembledInput = {
    system: InputSystem;
    user: InputUser;
  };

  type IterationResult = {
    shouldContinue: boolean;
  };

  export type Connectors<ApiResponse, ApiItemData> = {
    apiProvider: LlmLoopProvider.ProviderAdapter<ApiResponse, ApiItemData>;
    contentStorage: LlmLoopContentStorage.ContentStorageAdapter;
    statusStorage: LlmLoopStatusStorage.StatusStorageAdapter;
  };

  // # Functions

  const getSystemPrompt = async (): Promise<string[]> => [
    "Act like Marvin from the Hitchhiker's guide.",
  ];

  const getSystemPromptUpdates = async (
    lastSystemPrompt: string[],
    currentPrompt: string[],
  ): Promise<string[]> => {
    if (lastSystemPrompt == currentPrompt) return [];

    return [];
  };

  const getPrefixReset = async (): Promise<InputSystemReset> => ({
    type: InputPrefixType.Reset,
    systemPrompt: await getSystemPrompt(),
    addedToolDefinitions: [timeTool[0]],
  });

  const getPrefixContinuation = async (
    threadId: string,
    statusStorageAdapter: LlmLoopStatusStorage.StatusStorageAdapter,
  ): Promise<InputSystemContinuation> => {
    return {
      type: InputPrefixType.Continuation,
      systemPromptUpdates: await getSystemPromptUpdates(
        await statusStorageAdapter.getLastSystemPrompt(threadId),
        await statusStorageAdapter.getCurrentSystemPrompt(threadId),
      ),
      addedToolDefinitions: [],
      toolResults: [],
    };
  };

  const assemblePrefix = async (
    threadId: string,
    isEmpty: boolean,
    statusStorageAdapter: LlmLoopStatusStorage.StatusStorageAdapter,
  ): Promise<InputSystem> => {
    const prefix = !isEmpty
      ? await getPrefixContinuation(threadId, statusStorageAdapter)
      : await getPrefixReset();
    return prefix;
  };

  const assembleNextLlmCall = async <ApiResponse, ApiItemData>(
    threadId: string,
    llmRequest: InputUser,
    isEmpty: boolean,
    connectors: Connectors<ApiResponse, ApiItemData>,
  ) => {
    const prefix = await assemblePrefix(
      threadId,
      isEmpty,
      connectors.statusStorage,
    );
    const finalRequest: AssembledInput = {
      system: prefix,
      user: llmRequest,
    };

    return finalRequest;
  };

  const executeToolCalls = async (
    toolCalls: LlmLoopProviderIo.ToolCall[],
  ): Promise<ToolCallResult[]> => {
    return [];
  };

  const checkNextIteration = async <ApiResponse, ApiItemData>(
    threadId: string,
    messages: LlmLoopStatusStorage.QueueItem<LlmLoopStatusStorage.UserMessage>[],
    connectors: Connectors<ApiResponse, ApiItemData>,
  ): Promise<void> => {
    const llmRequest: InputUser = {
      messages: messages.map((qItem) => qItem.data.message),
    };
    const prevApiItems =
      await connectors.contentStorage.getApiItems<ApiItemData>(threadId);
    const finalRequest = await assembleNextLlmCall(
      threadId,
      llmRequest,
      prevApiItems.length === 0,
      connectors,
    );
    const finalRequestApiItems =
      connectors.apiProvider.storageAdapter.buildApiItemsFromAssembledInput(
        finalRequest,
      );
    await connectors.contentStorage.appendApiItems(
      threadId,
      finalRequestApiItems,
    );
    await connectors.statusStorage.confirmRunningMessages(threadId, messages);
    connectors.statusStorage.markStarted(threadId);
    let apiResponse: ApiResponse | null = null;
    try {
      apiResponse = await connectors.apiProvider.executeLlmRequest(
        prevApiItems,
        finalRequestApiItems,
      );
      connectors.statusStorage.markEnded(
        threadId,
        LlmLoopStatusStorage.ExecutionResult.Finished,
      );
    } catch (error) {
      connectors.statusStorage.markEnded(
        threadId,
        LlmLoopStatusStorage.ExecutionResult.Error,
      );
      traceError({
        message: "LLM execution failed!",
        error,
        prevApiItems,
        finalRequestApiItems,
      });
    }

    if (!apiResponse) {
      return;
    }

    const responseApiItems =
      connectors.apiProvider.storageAdapter.getApiItemsFromResponse(
        apiResponse,
      );
    await connectors.contentStorage.appendApiItems(threadId, responseApiItems);
  };

  export const wakeUp = async <ApiResponse, ApiItemData>(
    userId: string,
    connectors: Connectors<ApiResponse, ApiItemData>,
  ) => {
    const threadId = await connectors.statusStorage.leaseMainThread(userId);

    while (true) {
      const executionStatus =
        await connectors.statusStorage.getExecutionStatus(threadId);
      const pendingMessageQueueItems =
        await connectors.statusStorage.runPendingUserMessages(threadId);
      const isAlreadyRunning =
        executionStatus.lastStarted > executionStatus.lastEnded;
      const shouldContinue =
        !isAlreadyRunning &&
        (pendingMessageQueueItems.length > 0 ||
          executionStatus.lastResult ===
            LlmLoopStatusStorage.ExecutionResult.NeedsIteration);
      if (!shouldContinue) break;
      await checkNextIteration(threadId, pendingMessageQueueItems, connectors);
    }
  };
}
