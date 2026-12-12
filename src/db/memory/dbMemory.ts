import { LlmLoop, LlmLoopIo, LlmLoopProviderIo } from "../../design/agent.ts";

type Timestamp = number;

type ThreadData = {
  pendingUserMessages: LlmLoopIo.QueueItem<LlmLoopIo.UserRequest>[];
  messages: unknown[];
  runningData: {
    lastStarted: Timestamp;
    lastEnded: Timestamp;
    isFinalResult: boolean;
  };
};

const newThreadData = (): ThreadData => {
  return {
    pendingUserMessages: [],
    messages: [],
    runningData: {
      lastStarted: 0,
      lastEnded: 0,
      isFinalResult: true,
    },
  };
};

export class DbMemory implements LlmLoopIo.DbAdapter {
  userThreads: Map<string, ThreadData>;
  constructor() {
    this.userThreads = new Map();
  }
  getUserThread(userId: string) {
    if (!this.userThreads.has(userId)) {
      this.userThreads.set(userId, newThreadData());
    }
    const threadData = this.userThreads.get(userId);
    if (!threadData) throw new Error("Cannot load thread data");
    return threadData;
  }
  lockThread(userId: string) {
    const memoryThread = new MemoryThread(() => this.getUserThread(userId));
    return Promise.resolve(memoryThread);
  }
}

export class MemoryThread implements LlmLoopIo.Thread {
  threadData: ThreadData;
  constructor(getThreadData: () => ThreadData) {
    this.threadData = getThreadData();
  }
  shouldCompact() {
    return false;
  }
  isEmpty() {
    return this.threadData.messages.length === 0;
  }
  async getLastSystemPrompt() {
    return [""];
  }
  getRunningStatus() {
    const isRunning =
      this.threadData.runningData.lastStarted >
      this.threadData.runningData.lastEnded;
    if (isRunning) return LlmLoopIo.ThreadRunningStatus.Running;
    if (
      this.threadData.pendingUserMessages.length == 0 &&
      this.threadData.runningData.isFinalResult
    ) {
      return LlmLoopIo.ThreadRunningStatus.Idle;
    }
    return LlmLoopIo.ThreadRunningStatus.NeedsIteration;
  }
  async markRunning() {
    this.threadData.runningData.lastStarted = Date.now();
  }
  async markIdle() {
    this.threadData.runningData.lastEnded = Date.now();
    this.threadData.runningData.isFinalResult = true;
  }
  async markNeedsIteration() {
    this.threadData.runningData.lastEnded = Date.now();
    this.threadData.runningData.isFinalResult = false;
  }
  async saveOutput(output: LlmLoopProviderIo.Output) {
    this.threadData.messages = output.getMessages();
  }
  async getLastOutput(providerAdapter: LlmLoopProviderIo.ProviderIoAdapter) {
    const snapshot = providerAdapter.loadSnapshot(this.threadData.messages);
    return snapshot.getLastOutput();
  }
  async readPendingUserMessages() {
    const messages = this.threadData.pendingUserMessages;
    this.threadData.pendingUserMessages = [];
    return messages;
  }
}
