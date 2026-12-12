import { LlmLoopProviderIo } from "../../design/agent.ts";

export class OpenaiMemoryAdapter
  implements LlmLoopProviderIo.ProviderIoAdapter
{
  loadSnapshot(messages: unknown[]): LlmLoopProviderIo.Snapshot {
    return {
      getLastOutput: () => ({
        getMessages: () => messages,
        getToolCalls: () => [],
        isFinalMessage: () => true,
      }),
    };
  }
}
