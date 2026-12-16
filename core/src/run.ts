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
import { OpenaiAdapter } from "./providers/OpenaiAdapter.ts";

loadEnvFile();

// const dbAdapter = new DbMemory();
// const openaiMemoryAdapter = new OpenaiMemoryAdapter();

// dbAdapter.getUserThread("egor").pendingUserMessages.push({
//   id: "1",
//   status: LlmLoopIo.QueueItemStatus.Queued,
//   data: {
//     timing: LlmLoopIo.UserRequestTiming.IdleResponse,
//     message: "Send me 3 messages",
//   },
// });

const statusStorage = new MemoryStatusStorage();
statusStorage.getThread("egor").userMessageQueue.push({
  id: "1",
  status: LlmLoopStatusStorage.QueueItemStatus.Queued,
  data: {
    timing: LlmLoopStatusStorage.UserMessageTiming.IdleResponse,
    message: {
      role: LlmLoopContentStorage.LlmChatItemRole.User,
      type: LlmLoopContentStorage.LlmChatItemType.Message,
      id: "1",
      content: [
        {
          type: LlmLoopContentStorage.LlmMessageContentType.Text,
          text: "Send me 3 messages",
        },
      ],
    },
  },
});

LlmLoop.wakeUp(
  "egor",
  { tools: LlmLoop.baseTools() },
  {
    apiProvider: new OpenaiAdapter(),
    contentStorage: new MemoryContentStorage(),
    statusStorage: statusStorage,
  },
);
