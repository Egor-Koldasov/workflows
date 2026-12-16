import { loadEnvFile } from "node:process";
import {
  MemoryContentStorage,
  MemoryStatusStorage,
} from "./db/memory/memory-storage.ts";
import { LlmLoop } from "./design/agent.ts";
import {
  LlmLoopContentStorage,
  LlmLoopStatusStorage,
} from "./design/storage.ts";
import {
  OpenaiAdapter,
  type OpenaiResponsesApiItem,
} from "./providers/OpenaiAdapter.ts";

loadEnvFile();

const statusStorage = new MemoryStatusStorage();
const threadId = "egor";
const currentThread = statusStorage.getThread(threadId);
export const connectors = {
  apiProvider: new OpenaiAdapter(),
  contentStorage: new MemoryContentStorage(),
  statusStorage: statusStorage,
};

export const onMessage = (
  listener: (message: LlmLoopContentStorage.LlmItemMessage) => void,
) =>
  connectors.contentStorage.onApiItemsAppended<OpenaiResponsesApiItem>(
    threadId,
    (items) => {
      for (const item of items) {
        const chatItem =
          connectors.apiProvider.storageAdapter.apiItemToLlmChatItem(item);
        if (chatItem.type === LlmLoopContentStorage.LlmChatItemType.Message) {
          listener(chatItem);
        }
      }
    },
  );

export const sendUserMessage = async (text: string) => {
  currentThread.userMessageQueue.push({
    id: String(Date.now()),
    status: LlmLoopStatusStorage.QueueItemStatus.Queued,
    data: {
      timing: LlmLoopStatusStorage.UserMessageTiming.IdleResponse,
      message: {
        role: LlmLoopContentStorage.LlmChatItemRole.User,
        type: LlmLoopContentStorage.LlmChatItemType.Message,
        id: String(Date.now()),
        content: [
          {
            type: LlmLoopContentStorage.LlmMessageContentType.Text,
            text,
          },
        ],
      },
    },
  });

  await LlmLoop.wakeUp(threadId, { tools: LlmLoop.baseTools() }, connectors);
};
