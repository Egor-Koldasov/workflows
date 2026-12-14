import { LlmLoop } from "./agent.ts";

export namespace LlmLoopContentStorage {
  export enum ProviderApiName {
    OpenAiResponses = "openai-responses",
  }
  export type LlmProviderApiItem<ApiItemData> = {
    id: string;
    model?: string;
    isGenerated: boolean;
    providerApiName: ProviderApiName;
    providerApiData: ApiItemData;
  };
  export enum LlmChatItemType {
    Message = "message",
    ToolDefinition = "tool-definition",
    ToolCall = "tool-call",
    ToolCallResult = "tool-call-result",
    Reasoning = "reasoning",
    Unsupported = "unsupported",
  }
  export enum LlmChatItemRole {
    Developer = "developer",
    User = "user",
    Assistant = "assistant",
  }
  export enum LlmMessageContentType {
    Text = "text",
  }
  export type LlmItemMessage = {
    id: string;
    type: LlmChatItemType.Message;
    content: { text?: string; type: LlmMessageContentType }[];
    role: LlmChatItemRole;
    isFinalAnswer?: boolean;
  };
  export type LlmItemReasoning = {
    id: string;
    type: LlmChatItemType.Reasoning;
    text?: string;
  };
  export type LlmItemToolDefinition = {
    id: string;
    type: LlmChatItemType.ToolDefinition;
    name: string;
    description: string;
    parameters: unknown;
  };
  export type LlmItemToolCall = {
    id: string;
    callId: string;
    type: LlmChatItemType.ToolCall;
    name: string;
    params: string;
  };
  export type LlmItemToolCallResult = {
    id: string;
    callId: string;
    type: LlmChatItemType.ToolCallResult;
    output: unknown;
  };
  export type LlmItemUnsupported = {
    id: string;
    type: LlmChatItemType.Unsupported;
  };
  export type LlmChatItem =
    | LlmItemMessage
    | LlmItemReasoning
    | LlmItemToolDefinition
    | LlmItemToolCall
    | LlmItemToolCallResult
    | LlmItemUnsupported;

  export type ProviderStorageAdapter<ApiResponse, ApiItemData> = {
    getApiItemsFromResponse: (
      apiResponse: ApiResponse,
    ) => LlmProviderApiItem<ApiItemData>[];
    apiItemToLlmChatItem: (
      apiItem: LlmProviderApiItem<ApiItemData>,
    ) => LlmChatItem;
    buildApiItemsFromAssembledInput: (
      assembledInput: LlmLoop.AssembledInput,
    ) => LlmProviderApiItem<ApiItemData>[];
    // TODO: Add a reverse convertor to switch different providers with incompatible APIs
    // buildLlmInputFromChatItems: (llmChatItems: LlmChatItem[]) => ApiInput;
  };

  export type ApiItemsListener<ApiItemData> = (
    items: readonly LlmProviderApiItem<ApiItemData>[],
  ) => void;

  export type ContentStorageAdapter = {
    onApiItemsAppended: <ApiItemData>(
      threadId: string,
      listener: ApiItemsListener<ApiItemData>,
    ) => () => void;
    getApiItems: <ApiItemData>(
      threadId: string,
    ) => Promise<LlmProviderApiItem<ApiItemData>[]>;
    appendApiItems: <ApiItemData>(
      threadId: string,
      apiItems: LlmProviderApiItem<ApiItemData>[],
    ) => Promise<void>;
  };
}

export namespace LlmLoopStatusStorage {
  type Timestamp = number;
  export enum QueueItemStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
  }
  export type QueueItem<T> = {
    id: string;
    status: QueueItemStatus;
    data: T;
  };
  export enum UserMessageTiming {
    IdleResponse,
    OngoingInsertion,
  }
  export type UserMessage = {
    message: LlmLoopContentStorage.LlmItemMessage;
    timing: UserMessageTiming;
  };
  export enum ExecutionResult {
    Finished,
    NeedsIteration,
    Error,
  }
  export type ThreadExecutionStatus = {
    lastStarted: Timestamp;
    lastEnded: Timestamp;
    lastResult: ExecutionResult;
  };
  export type ThreadStatusData = {
    id: string;
    userId: string;
    userMessageQueue: QueueItem<UserMessage>[];
    llmExecutionStatus: ThreadExecutionStatus;
    lastSystemPrompt: string[];
    currentSystemPrompt: string[];
    lease: {};
  };

  export type StatusStorageAdapter = {
    leaseMainThread: (userId: string) => Promise<string>;
    runPendingUserMessages: (
      threadId: string,
    ) => Promise<QueueItem<UserMessage>[]>;
    confirmRunningMessages: (
      threadId: string,
      runningMessages: QueueItem<UserMessage>[],
    ) => Promise<void>;
    getLastSystemPrompt: (threadId: string) => Promise<string[]>;
    getCurrentSystemPrompt: (threadId: string) => Promise<string[]>;
    getExecutionStatus: (threadId: string) => Promise<ThreadExecutionStatus>;
    markStarted: (threadId: string) => void;
    markEnded: (threadId: string, executionResult: ExecutionResult) => void;
  };
}
