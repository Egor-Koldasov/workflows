import OpenAI from "openai";
import { toResponseInputItem } from "openai/lib/responses/ResponseInputItems.mjs";
import { ResponseInputItem } from "openai/resources/responses/responses.mjs";
import { LlmLoop, LlmLoopProvider } from "../design/agent.ts";
import { LlmLoopContentStorage } from "../design/storage.ts";
import { traceError } from "../monitoring/traceError.ts";
import { newUuid } from "../util/newUuid.ts";

export type OpenaiResponsesApiItem =
  | OpenAI.Responses.ResponseOutputItem
  | OpenAI.Responses.ResponseInputItem;

const getLlmChatItemRoleFromApiItem = (
  apiRole: string,
): LlmLoopContentStorage.LlmChatItemRole => {
  switch (apiRole) {
    case LlmLoopContentStorage.LlmChatItemRole.Developer:
    case LlmLoopContentStorage.LlmChatItemRole.User:
    case LlmLoopContentStorage.LlmChatItemRole.Assistant:
      return apiRole;
    default:
      return LlmLoopContentStorage.LlmChatItemRole.Assistant;
  }
};

const OpenaiStorageAdapter: LlmLoopContentStorage.ProviderStorageAdapter<
  OpenAI.Responses.Response,
  OpenaiResponsesApiItem
> = {
  getApiItemsFromResponse(
    apiResponse: OpenAI.Responses.Response,
  ): LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem>[] {
    return apiResponse.output.map((outputItem) => {
      return {
        id: outputItem.id || newUuid(),
        isGenerated: true,
        model: apiResponse.model,
        providerApiName: LlmLoopContentStorage.ProviderApiName.OpenAiResponses,
        providerApiData: outputItem,
      };
    });
  },
  apiItemToLlmChatItem(
    apiItem: LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem>,
  ): LlmLoopContentStorage.LlmChatItem {
    switch (apiItem.providerApiData.type) {
      case "message":
        const content =
          typeof apiItem.providerApiData.content === "string"
            ? [
                {
                  type: LlmLoopContentStorage.LlmMessageContentType.Text,
                  text: apiItem.providerApiData.content,
                },
              ]
            : apiItem.providerApiData.content.map((contentItem) => {
                let text: string | undefined = undefined;
                if (
                  contentItem.type === "input_text" ||
                  contentItem.type === "output_text"
                ) {
                  text = contentItem.text;
                }
                return {
                  type: LlmLoopContentStorage.LlmMessageContentType.Text,
                  text,
                };
              });
        return {
          id: apiItem.id,
          type: LlmLoopContentStorage.LlmChatItemType.Message,
          role: getLlmChatItemRoleFromApiItem(apiItem.providerApiData.role),
          content,
        };
      case "reasoning":
        // TODO: check for possible reasoning text for models that expose it
        return {
          id: apiItem.id,
          type: LlmLoopContentStorage.LlmChatItemType.Reasoning,
        };
      case "additional_tools":
        const tool = apiItem.providerApiData.tools[0];
        if (tool && tool.type === "function") {
          return {
            id: apiItem.id,
            type: LlmLoopContentStorage.LlmChatItemType.ToolDefinition,
            name: tool.name,
            description: tool.description ?? "",
            parameters: tool.parameters,
          };
        }
        break;
      case "function_call":
        return {
          id: apiItem.id,
          type: LlmLoopContentStorage.LlmChatItemType.ToolCall,
          name: apiItem.providerApiData.name,
          callId: apiItem.providerApiData.call_id,
          params: apiItem.providerApiData.arguments,
        };
      case "function_call_output":
        return {
          id: apiItem.id,
          type: LlmLoopContentStorage.LlmChatItemType.ToolCallResult,
          callId: apiItem.providerApiData.call_id ?? "",
          output: apiItem.providerApiData.output,
        };
      default:
        break;
    }
    traceError({
      message: "Unsupported LlmChatItem",
      apiItem,
    });
    return {
      id: apiItem.id,
      type: LlmLoopContentStorage.LlmChatItemType.Unsupported,
    };
  },
  buildApiItemsFromAssembledInput(
    assembledInput: LlmLoop.AssembledInput,
  ): LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem>[] {
    const systemMessages: LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem>[] =
      [];
    if (assembledInput.system.type === LlmLoop.InputPrefixType.Reset) {
      systemMessages.push(
        ...assembledInput.system.systemPrompt.map(
          (
            systemPromptItem,
          ): LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem> => ({
            id: newUuid(),
            isGenerated: false,
            providerApiName:
              LlmLoopContentStorage.ProviderApiName.OpenAiResponses,
            providerApiData: {
              role: "developer",
              type: "message",
              content: [
                {
                  type: "input_text",
                  text: systemPromptItem,
                },
              ],
            },
          }),
        ),
      );
    }
    const userMessages = assembledInput.user.messages.map(
      (
        userMessage,
      ): LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem> => ({
        id: userMessage.id || newUuid(),
        isGenerated: false,
        providerApiName: LlmLoopContentStorage.ProviderApiName.OpenAiResponses,
        providerApiData: {
          role: "user",
          type: "message",
          content: userMessage.content.map((contentItem) => ({
            type: "input_text",
            text: contentItem.text ?? "",
          })),
        },
      }),
    );
    let toolOutputMessages: LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem>[] =
      [];
    if (assembledInput.system.type === LlmLoop.InputPrefixType.Continuation) {
      toolOutputMessages = assembledInput.system.toolResults.map(
        (
          toolResult,
        ): LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem> => ({
          id: newUuid(),
          isGenerated: false,
          providerApiName:
            LlmLoopContentStorage.ProviderApiName.OpenAiResponses,
          providerApiData: {
            type: "function_call_output",
            call_id: toolResult.callId,
            output: JSON.stringify(toolResult.output),
          },
        }),
      );
    }
    const toolMessages = assembledInput.system.addedToolDefinitions.map(
      (
        toolDefinition,
      ): LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem> => ({
        id: newUuid(),
        isGenerated: false,
        providerApiName: LlmLoopContentStorage.ProviderApiName.OpenAiResponses,
        providerApiData: {
          type: "additional_tools",
          role: "developer",
          tools: [
            {
              ...toolDefinition,
              type: "function",
              strict: true,
            },
          ],
        },
      }),
    );
    return [
      ...systemMessages,
      ...toolMessages,
      ...toolOutputMessages,
      ...userMessages,
    ];
  },
};

export class OpenaiAdapter implements LlmLoopProvider.ProviderAdapter<
  OpenAI.Responses.Response,
  OpenaiResponsesApiItem
> {
  client: OpenAI;
  storageAdapter = OpenaiStorageAdapter;

  constructor() {
    this.client = new OpenAI({
      apiKey: process.env.ACCESS_TOKEN,
    });
  }
  async executeLlmRequest(
    prefix: LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem>[],
    postfix: LlmLoopContentStorage.LlmProviderApiItem<OpenaiResponsesApiItem>[],
  ): Promise<OpenAI.Responses.Response> {
    const input: ResponseInputItem[] = [];
    for (const apiItem of [...prefix, ...postfix]) {
      const inputItem = toResponseInputItem(apiItem.providerApiData);
      if (!inputItem) {
        traceError({
          message: "Failed to parse an api item from the provider data",
          apiItem,
        });
        continue;
      }
      input.push(inputItem);
    }

    // console.log("input", JSON.stringify(input, undefined, 2));
    const openaiOutputStream = await this.client.responses.create({
      model: "gpt-6.3-astra",
      input,
      store: false,
      stream: true,
    });

    for await (const event of openaiOutputStream) {
      if (event.type === "response.completed") {
        // console.log("openaiOutput", JSON.stringify(openaiOutput, undefined, 2));
        return event.response;
      }

      if (event.type === "error") {
        throw new Error(event.message);
      }

      if (
        event.type === "response.failed" ||
        event.type === "response.incomplete"
      ) {
        throw new Error(event.response.error?.message ?? event.type);
      }
    }

    throw new Error("Stream ended unexpectedly");
  }
}
