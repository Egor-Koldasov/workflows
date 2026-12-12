import { loadEnvFile } from "node:process";
import {
  MemoryContentStorage,
  MemoryStatusStorage,
} from "./db/memory/dbMemory.ts";
import { LlmLoop } from "./design/agent.ts";
import {
  LlmLoopContentStorage,
  LlmLoopStatusStorage,
} from "./design/storage.ts";
import { OpenaiAdapter } from "./providers/OpenaiAdapter.ts";

loadEnvFile();

const statusStorage = new MemoryStatusStorage();
const threadId = "egor";
const currentThread = statusStorage.getThread(threadId);
const connectors = {
  apiProvider: new OpenaiAdapter(),
  contentStorage: new MemoryContentStorage(),
  statusStorage: statusStorage,
};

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

  await LlmLoop.wakeUp(threadId, connectors);
};
