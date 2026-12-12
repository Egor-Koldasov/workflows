// Separate storage of a LLM data and a state?

export namespace LlmLoopStorage {
  export enum ProviderApiName {
    OpenAiResponses = "openai-responses",
  }
  export type LlmProviderApiItem<ApiItemData> = {
    model: string;
    providerApiName: ProviderApiName;
    providerApiData: ApiItemData;
  };
  export enum LlmChatItemType {
    Message = "message",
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
  export type LlmItemUnsupported = {
    id: string;
    type: LlmChatItemType.Unsupported;
  };
  export type LlmChatItem =
    | LlmItemMessage
    | LlmItemReasoning
    | LlmItemUnsupported;

  export type ProviderStorageAdapter<ApiResponse, ApiItemData> = {
    getApiItemsFromResponse: (
      apiResponse: ApiResponse,
    ) => LlmProviderApiItem<ApiItemData>[];
    apiItemToLlmChatItem: (
      apiItem: LlmProviderApiItem<ApiItemData>,
    ) => LlmChatItem;
    // TODO: Add a reverse convertor to switch different providers with incompatible APIs
    // buildLlmInputFromChatItems: (llmChatItems: LlmChatItem[]) => ApiInput;
  };
}
