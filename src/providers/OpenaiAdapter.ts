import OpenAI from "openai";
import {
  LlmLoop,
  LlmLoopIo,
  LlmLoopProvider,
  LlmLoopProviderIo,
} from "../design/agent.ts";
import { ResponseInputItem } from "openai/resources/responses/responses.mjs";
import { LlmLoopStorage } from "../design/storage.ts";
import { toResponseInputItem } from "openai/lib/responses/ResponseInputItems.mjs";
import { traceError } from "../monitoring/traceError.ts";
import { newUuid } from "../util/newUuid.ts";

export type OpenaiResponsesApiItem = (
  | OpenAI.Responses.ResponseOutputItem
  | OpenAI.Responses.ResponseInputItem
) & {
  id: string;
};

const getLlmChatItemRoleFromApiItem = (
  apiRole: string,
): LlmLoopStorage.LlmChatItemRole => {
  switch (apiRole) {
    case LlmLoopStorage.LlmChatItemRole.Developer:
    case LlmLoopStorage.LlmChatItemRole.User:
    case LlmLoopStorage.LlmChatItemRole.Assistant:
      return apiRole;
    default:
      return LlmLoopStorage.LlmChatItemRole.Assistant;
  }
};

const OpenaiLlmLoopStorageAdapter: LlmLoopStorage.ProviderStorageAdapter<
  OpenAI.Responses.Response,
  OpenaiResponsesApiItem
> = {
  getApiItemsFromResponse(
    apiResponse: OpenAI.Responses.Response,
  ): LlmLoopStorage.LlmProviderApiItem<OpenaiResponsesApiItem>[] {
    return apiResponse.output.map((outputItem) => {
      const providerApiData = { id: "", ...outputItem };
      if (!providerApiData.id) {
        providerApiData.id = newUuid();
      }
      return {
        model: apiResponse.model,
        providerApiName: LlmLoopStorage.ProviderApiName.OpenAiResponses,
        providerApiData,
      };
    });
    // .filter(
    //   (
    //     apiItem,
    //   ): apiItem is typeof apiItem & {
    //     providerApiData: NonNullable<(typeof apiItem)["providerApiData"]>;
    //   } => {
    //     if (!apiItem.providerApiData) {
    //       traceError({
    //         message: "Failed to parse an api item from the response",
    //         apiItem,
    //         apiResponse,
    //       });
    //       return false;
    //     }
    //     return true;
    //   },
    // );
  },
  apiItemToLlmChatItem(
    apiItem: LlmLoopStorage.LlmProviderApiItem<OpenaiResponsesApiItem>,
  ): LlmLoopStorage.LlmChatItem {
    switch (apiItem.providerApiData.type) {
      case "message":
        const content =
          typeof apiItem.providerApiData.content === "string"
            ? [
                {
                  type: LlmLoopStorage.LlmMessageContentType.Text,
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
                  type: LlmLoopStorage.LlmMessageContentType.Text,
                  text,
                };
              });
        return {
          id: apiItem.providerApiData.id,
          type: LlmLoopStorage.LlmChatItemType.Message,
          role: getLlmChatItemRoleFromApiItem(apiItem.providerApiData.role),
          content,
        };
      case "reasoning":
        // TODO: check for possible reasoning text for models that expose it
        return {
          id: apiItem.providerApiData.id,
          type: LlmLoopStorage.LlmChatItemType.Reasoning,
        };
      default:
        return {
          id: apiItem.providerApiData.id,
          type: LlmLoopStorage.LlmChatItemType.Unsupported,
        };
    }
  },
};

export class OpenaiAdapter implements LlmLoopProvider.ProviderAdapter {
  client: OpenAI;
  ioAdapter: LlmLoopProviderIo.ProviderIoAdapter;

  constructor(ioAdapter: LlmLoopProviderIo.ProviderIoAdapter) {
    this.client = new OpenAI();
    this.ioAdapter = ioAdapter;
  }
  async executeLlmRequest(
    thread: LlmLoopIo.Thread,
    llmRequest: LlmLoop.FinalInput,
  ): Promise<LlmLoopProviderIo.Output> {
    const input: ResponseInputItem[] = [];
    const postfixMessages = llmRequest.postfix.userRequests.map(
      (userMessage): ResponseInputItem => ({
        role: "user",
        content: userMessage.message,
      }),
    );
    if (llmRequest.prefix.type === LlmLoop.InputPrefixType.Reset) {
      input.push(
        ...llmRequest.prefix.systemPrompt.map(
          (systemPromptItem): ResponseInputItem => ({
            role: "developer",
            content: systemPromptItem,
          }),
        ),
        ...postfixMessages,
      );
    } else {
      const prevMessages = (
        await llmRequest.prefix.thread.getLastOutput(this.ioAdapter)
      ).getMessages();
      input.push(...(prevMessages as ResponseInputItem[]), ...postfixMessages);
    }
    console.log("input", JSON.stringify(input, undefined, 2));
    const openaiOutput = await this.client.responses.create({
      model: "gpt-6-luna",
      input,
    });
    // const openaiOutput2 = await this.client.responses.create({
    //   model: "gpt-6-luna",
    //   input: [...input, ...openaiOutput.output],
    // });
    console.log("openaiOutput", JSON.stringify(openaiOutput, undefined, 2));
    const snapshot = this.ioAdapter.loadSnapshot(openaiOutput.output);
    const output = snapshot.getLastOutput();
    return output;
  }
}
