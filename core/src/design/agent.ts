/**
 * An architecture for an infinite-single-threaded agent.
 */

import { traceError } from "../monitoring/traceError.ts";
import { timeTool } from "../tools/timeTool.ts";
import { newUuid } from "../util/newUuid.ts";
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

  export type Config = {
    /**
     * TODO:
     * 1. Allow passing tool definitions when calling LlmLoop (wakeUp).
     * 2. Keep track of the passed tools.
     * 2.1. Don't repeat tools definitions that already exist in the prefix.
     * 2.2. Define new tools in the prefix with "additional_tools" and similar functionality (pass the required data to the provider adapter).
     * 2.3. Disable removed tool definitions. Research how to disable the tools without breaking cache.
     */
    tools: LlmLoopTools.ToolPair<any>[];
  };

  // # Functions
  export const baseTools = (): LlmLoopTools.ToolPair<any>[] => {
    return [timeTool];
  };

  const findToolByName = (
    tools: LlmLoopTools.ToolPair<unknown>[],
    name: string,
  ): LlmLoopTools.ToolPair<unknown> | null =>
    tools.find(([tool]) => tool.name === name) ?? null;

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

  const getPrefixReset = async (
    tools: LlmLoopTools.ToolPair<unknown>[],
  ): Promise<InputSystemReset> => ({
    type: InputPrefixType.Reset,
    systemPrompt: await getSystemPrompt(),
    addedToolDefinitions: tools.map(([toolDefinition]) => toolDefinition),
  });

  const getPrefixContinuation = async (
    statusStorageAdapter: LlmLoopStatusStorage.StatusStorageAdapter,
    threadId: string,
    toolResults: LlmLoopContentStorage.LlmItemToolCallResult[],
  ): Promise<InputSystemContinuation> => {
    return {
      type: InputPrefixType.Continuation,
      systemPromptUpdates: await getSystemPromptUpdates(
        await statusStorageAdapter.getLastSystemPrompt(threadId),
        await statusStorageAdapter.getCurrentSystemPrompt(threadId),
      ),
      addedToolDefinitions: [],
      toolResults,
    };
  };

  const assemblePrefix = async (
    tools: LlmLoopTools.ToolPair<unknown>[],
    statusStorageAdapter: LlmLoopStatusStorage.StatusStorageAdapter,
    threadId: string,
    isEmpty: boolean,
    toolResults: LlmLoopContentStorage.LlmItemToolCallResult[],
  ): Promise<InputSystem> => {
    const prefix = !isEmpty
      ? await getPrefixContinuation(statusStorageAdapter, threadId, toolResults)
      : await getPrefixReset(tools);
    return prefix;
  };

  const assembleNextLlmCall = async <ApiResponse, ApiItemData>(
    config: Config,
    connectors: Connectors<ApiResponse, ApiItemData>,
    threadId: string,
    llmRequest: InputUser,
    isEmpty: boolean,
    toolResults: LlmLoopContentStorage.LlmItemToolCallResult[],
  ) => {
    const prefix = await assemblePrefix(
      config.tools,
      connectors.statusStorage,
      threadId,
      isEmpty,
      toolResults,
    );
    const finalRequest: AssembledInput = {
      system: prefix,
      user: llmRequest,
    };

    return finalRequest;
  };

  const isGeneratedMessage = async (
    message: LlmLoopContentStorage.LlmChatItem,
  ) => {
    switch (message.type) {
      case LlmLoopContentStorage.LlmChatItemType.Message:
        return message.role === LlmLoopContentStorage.LlmChatItemRole.Assistant;
      case LlmLoopContentStorage.LlmChatItemType.Reasoning:
      case LlmLoopContentStorage.LlmChatItemType.ToolCall:
      case LlmLoopContentStorage.LlmChatItemType.Unsupported:
        return true;
      default:
        return false;
    }
  };

  const getLastResponse = async <ApiResponse, ApiItemData>(
    connectors: Connectors<ApiResponse, ApiItemData>,
    apiItems: LlmLoopContentStorage.LlmProviderApiItem<ApiItemData>[],
  ): Promise<LlmLoopContentStorage.LlmChatItem[]> => {
    let firstIndex = -1;
    for (let i = apiItems.length - 1; i >= 0; i--) {
      const iApiItem = apiItems[i];
      if (!iApiItem.isGenerated) break;
      firstIndex = i;
    }
    if (firstIndex < 0) return [];
    return apiItems
      .slice(firstIndex)
      .map(connectors.apiProvider.storageAdapter.apiItemToLlmChatItem);
  };

  const getActiveToolCalls = (
    lastResponse: LlmLoopContentStorage.LlmChatItem[],
  ): LlmLoopContentStorage.LlmItemToolCall[] => {
    const activeToolCallItems: LlmLoopContentStorage.LlmItemToolCall[] = [];
    const resolvedCallIds = new Set<string>();
    for (let i = lastResponse.length - 1; i >= 0; i--) {
      const iChatItem = lastResponse[i];
      if (
        iChatItem.type === LlmLoopContentStorage.LlmChatItemType.ToolCallResult
      ) {
        resolvedCallIds.add(iChatItem.callId);
        continue;
      }
      if (iChatItem.type === LlmLoopContentStorage.LlmChatItemType.ToolCall) {
        if (!resolvedCallIds.has(iChatItem.callId)) {
          activeToolCallItems.push(iChatItem);
        }
      }
    }
    return activeToolCallItems;
  };

  const executeToolCalls = async (
    tools: LlmLoopTools.ToolPair<unknown>[],
    toolCalls: LlmLoopContentStorage.LlmItemToolCall[],
  ): Promise<LlmLoopContentStorage.LlmItemToolCallResult[]> => {
    const toolCallResultList = await Promise.all(
      toolCalls.map(
        async (
          toolCall,
        ): Promise<LlmLoopContentStorage.LlmItemToolCallResult> => {
          const toolPair = findToolByName(tools, toolCall.name);
          const toolCallResultBase = {
            id: newUuid(),
            callId: toolCall.callId,
            type: LlmLoopContentStorage.LlmChatItemType.ToolCallResult as const,
          };
          if (!toolPair) {
            traceError({
              message: "Failed to find the tool handler",
              toolCall,
            });
            return {
              ...toolCallResultBase,
              output: {
                error: {
                  message: "Tool not found",
                },
              },
            };
          }
          const [, toolExecutor] = toolPair;
          let paramsDeserialized;
          try {
            paramsDeserialized = JSON.parse(toolCall.params);
          } catch (error) {
            traceError({
              message: "Failed to deserialize tool params",
              toolCall,
              error,
            });
            return {
              ...toolCallResultBase,
              output: {
                error: {
                  message: "Failed to deserialize tool params",
                  params: toolCall.params,
                  error,
                },
              },
            };
          }
          const paramsValidationResult =
            toolExecutor.paramsValidator.safeParse(paramsDeserialized);
          if (!paramsValidationResult.success) {
            traceError({
              message: "Invalid tool params",
              toolCall,
              error: paramsValidationResult.error,
            });
            return {
              ...toolCallResultBase,
              output: {
                error: {
                  message: "Invalid tool params",
                  params: toolCall.params,
                  error: paramsValidationResult.error,
                },
              },
            };
          }
          const toolResultPromise = toolExecutor.execute(
            paramsValidationResult.data,
          );
          return toolResultPromise.then((toolResult) => ({
            ...toolCallResultBase,
            output: toolResult,
          }));
        },
      ),
    );
    return toolCallResultList;
  };

  const runIteration = async <ApiResponse, ApiItemData>(
    config: Config,
    connectors: Connectors<ApiResponse, ApiItemData>,
    threadId: string,
    prevApiItems: LlmLoopContentStorage.LlmProviderApiItem<ApiItemData>[],
    activeToolCalls: LlmLoopContentStorage.LlmItemToolCall[],
    messages: LlmLoopStatusStorage.QueueItem<LlmLoopStatusStorage.UserMessage>[],
  ): Promise<void> => {
    const inputUser: InputUser = {
      messages: messages.map((qItem) => qItem.data.message),
    };
    const toolResults = await executeToolCalls(config.tools, activeToolCalls);
    const finalRequest = await assembleNextLlmCall(
      config,
      connectors,
      threadId,
      inputUser,
      prevApiItems.length === 0,
      toolResults,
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
    config: Config,
    connectors: Connectors<ApiResponse, ApiItemData>,
    userId: string,
  ) => {
    const threadId = await connectors.statusStorage.leaseMainThread(userId);

    while (true) {
      const executionStatus =
        await connectors.statusStorage.getExecutionStatus(threadId);
      const pendingMessageQueueItems =
        await connectors.statusStorage.runPendingUserMessages(threadId);
      const lastApiItems =
        await connectors.contentStorage.getApiItems<ApiItemData>(threadId);
      const lastResponse = await getLastResponse(connectors, lastApiItems);
      const activeToolCalls = getActiveToolCalls(lastResponse);
      const isAlreadyRunning =
        executionStatus.lastStarted > executionStatus.lastEnded;
      const shouldContinue =
        !isAlreadyRunning &&
        (pendingMessageQueueItems.length > 0 ||
          activeToolCalls.length > 0 ||
          executionStatus.lastResult ===
            LlmLoopStatusStorage.ExecutionResult.NeedsIteration);
      if (!shouldContinue) break;
      await runIteration(
        config,
        connectors,
        threadId,
        lastApiItems,
        activeToolCalls,
        pendingMessageQueueItems,
      );
    }
  };
}
