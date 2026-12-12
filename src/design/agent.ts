/**
 * An architecture for an infinite-single-threaded agent.
 */

import { LlmLoopStorage } from "./storage.ts";

class NotImplemented extends Error {
  message = "Not implemented";
}

export namespace LlmLoopProvider {
  export type ProviderAdapter = {
    executeLlmRequest: (
      thread: LlmLoopIo.Thread,
      llmRequest: LlmLoop.FinalInput,
    ) => Promise<LlmLoopProviderIo.Output>;
    // executeLlmRequest: (
    //   thread: LlmLoopIo.Thread,
    //   llmRequest: LlmLoop.FinalInput,
    // ) => Promise<LlmLoopStorage.LlmChatItem[]>;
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

export namespace LlmLoopIo {
  // # Types
  export type Prompt = string[];

  export enum ThreadRunningStatus {
    Idle,
    NeedsIteration,
    Running,
  }

  export type DbAdapter = {
    lockThread: (userId: string) => Promise<LlmLoopIo.Thread>;
  };

  export type Thread = {
    shouldCompact: () => boolean;
    isEmpty: () => boolean;
    getLastSystemPrompt: () => Promise<Prompt>;
    getRunningStatus: () => ThreadRunningStatus;
    markRunning: () => Promise<void>;
    markIdle: () => Promise<void>;
    markNeedsIteration: () => Promise<void>;
    saveOutput: (output: LlmLoopProviderIo.Output) => Promise<void>;
    getLastOutput: (
      adapter: LlmLoopProviderIo.ProviderIoAdapter,
    ) => Promise<LlmLoopProviderIo.Output>;
    readPendingUserMessages: () => Promise<QueueItem<UserRequest>[]>;
  };

  export enum UserRequestTiming {
    IdleResponse,
    OngoingInsertion,
  }

  export type UserRequest = {
    message: string;
    timing: UserRequestTiming;
  };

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
  // # Mocks

  // # Functions

  export const confirmUserMessagesHandled = async (
    userMessages: QueueItem<UserRequest>[],
  ) => {};
}

export namespace LlmLoop {
  // # Types

  type ToolCallResult = {
    callId: string;
    output: unknown;
  };

  type InputPostfix = {
    userId: string;
    userRequests: LlmLoopIo.UserRequest[];
    toolResults: ToolCallResult[];
  };

  export enum InputPrefixType {
    Reset,
    Continuation,
  }

  type InputPrefixReset = {
    type: InputPrefixType.Reset;
    systemPrompt: LlmLoopIo.Prompt;
  };

  type InputPrefixContinuation = {
    type: InputPrefixType.Continuation;
    thread: LlmLoopIo.Thread;
    systemPromptUpdates: LlmLoopIo.Prompt;
  };

  type InputPrefix = InputPrefixReset | InputPrefixContinuation;

  export type FinalInput = {
    prefix: InputPrefix;
    postfix: InputPostfix;
  };

  type IterationResult = {
    shouldContinue: boolean;
  };

  // # Functions

  const getSystemPrompt = async (): Promise<LlmLoopIo.Prompt> => [];

  const getSystemPromptUpdates = async (
    lastSystemPrompt: LlmLoopIo.Prompt,
    currentPrompt: LlmLoopIo.Prompt,
  ): Promise<LlmLoopIo.Prompt> => {
    if (lastSystemPrompt == currentPrompt) return [];

    return [];
  };

  const getPrefixReset = async (): Promise<InputPrefixReset> => ({
    type: InputPrefixType.Reset,
    systemPrompt: await getSystemPrompt(),
  });

  const getPrefixContinuation = async (
    thread: LlmLoopIo.Thread,
  ): Promise<InputPrefixContinuation> => {
    const systemPrompt = await getSystemPrompt();
    const lastSystemPrompt = await thread.getLastSystemPrompt();

    // TODO: handle compaction

    return {
      type: InputPrefixType.Continuation,
      thread,
      systemPromptUpdates: await getSystemPromptUpdates(
        lastSystemPrompt,
        systemPrompt,
      ),
    };
  };

  const assemblePrefix = async (
    thread: LlmLoopIo.Thread,
  ): Promise<InputPrefix> => {
    const prefix = !thread.isEmpty()
      ? await getPrefixContinuation(thread)
      : await getPrefixReset();
    return prefix;
  };

  const assembleNextLlmCall = async (
    thread: LlmLoopIo.Thread,
    llmRequest: InputPostfix,
  ) => {
    const prefix = await assemblePrefix(thread);
    const finalRequest: FinalInput = {
      prefix,
      postfix: llmRequest,
    };

    return finalRequest;
  };

  const executeToolCalls = async (
    toolCalls: LlmLoopProviderIo.ToolCall[],
  ): Promise<ToolCallResult[]> => {
    return [];
  };

  const checkNextIteration = async (
    thread: LlmLoopIo.Thread,
    userId: string,
    providerIoAdapter: LlmLoopProviderIo.ProviderIoAdapter,
    providerAdapter: LlmLoopProvider.ProviderAdapter,
  ): Promise<IterationResult> => {
    const lastOutput = await thread.getLastOutput(providerIoAdapter);
    const toolCalls = lastOutput.getToolCalls();
    const [toolResults, userMessagesFromQueue] = await Promise.all([
      await executeToolCalls(toolCalls),
      await thread.readPendingUserMessages(),
    ]);
    const llmRequest: InputPostfix = {
      userRequests: userMessagesFromQueue.map((queueItem) => queueItem.data),
      toolResults,
      userId,
    };
    const finalRequest = await assembleNextLlmCall(thread, llmRequest);
    const nextOutput = await providerAdapter.executeLlmRequest(
      thread,
      finalRequest,
    );
    await LlmLoopIo.confirmUserMessagesHandled(userMessagesFromQueue);

    // Instead save a result and add a queue job
    await thread.saveOutput(nextOutput);
    if (nextOutput.isFinalMessage()) {
      thread.markIdle();
      return { shouldContinue: false };
    } else {
      thread.markNeedsIteration();
      return { shouldContinue: true };
    }
  };

  export const wakeUp = async (
    userId: string,
    dbAdapter: LlmLoopIo.DbAdapter,
    providerIoAdapter: LlmLoopProviderIo.ProviderIoAdapter,
    providerAdapter: LlmLoopProvider.ProviderAdapter,
  ) => {
    const thread = await dbAdapter.lockThread(userId);
    let shouldContinue =
      thread.getRunningStatus() ===
      LlmLoopIo.ThreadRunningStatus.NeedsIteration;
    while (shouldContinue) {
      const iterationResult = await checkNextIteration(
        thread,
        userId,
        providerIoAdapter,
        providerAdapter,
      );
      shouldContinue = iterationResult.shouldContinue;
    }
  };
}
