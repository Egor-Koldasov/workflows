import { LlmLoop, LlmLoopIo } from "./design/agent.ts";
import { DbMemory } from "./db/memory/dbMemory.ts";
import { OpenaiMemoryAdapter } from "./db/memory/openaiMemoryAdapter.ts";
import { loadEnvFile } from "node:process";
import { OpenaiAdapter } from "./providers/OpenaiAdapter.ts";

loadEnvFile();

const dbAdapter = new DbMemory();
const openaiMemoryAdapter = new OpenaiMemoryAdapter();

dbAdapter.getUserThread("egor").pendingUserMessages.push({
  id: "1",
  status: LlmLoopIo.QueueItemStatus.Queued,
  data: {
    timing: LlmLoopIo.UserRequestTiming.IdleResponse,
    message: "Send me 3 messages",
  },
});

LlmLoop.wakeUp(
  "egor",
  dbAdapter,
  openaiMemoryAdapter,
  new OpenaiAdapter(openaiMemoryAdapter),
);
