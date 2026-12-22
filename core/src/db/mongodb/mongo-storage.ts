import { randomUUID } from "node:crypto";
import { MongoServerError, type Db, type Collection } from "mongodb";
import {
  MemoryContentStorage,
  MemoryStatusStorage,
} from "../memory/memory-storage.ts";
import {
  LlmLoopContentStorage as Content,
  LlmLoopStatusStorage as Status,
} from "../../design/storage.ts";

type Pending = Status.QueueItem<Status.UserMessage>;
type Item = Content.LlmProviderApiItem<unknown>;

export type MongoThread = {
  _id: string;
  title: string;
  updatedAt: Date;
  revision: number;
  items: Item[];
  queue: Pending[];
  execution: Status.ThreadExecutionStatus;
  lease?: { token: string; expiresAt: Date };
};

const leaseMs = 60_000;
const initialStatus = {
  lastStarted: 0,
  lastEnded: 0,
  lastResult: Status.ExecutionResult.Finished,
};

// A turn gets a private snapshot. Other clients may enqueue while it runs.
// Only the current lease holder can commit a batch or release the thread.
class MongoContentStorage extends MemoryContentStorage {
  private inputs = new Map<string, Pending>();
  constructor(
    private threads: Collection<MongoThread>,
    private owner: { _id: string; "lease.token": string },
    items: Item[],
    first: Pending,
  ) {
    super();
    this.apiItems.set(owner._id, items);
    this.inputs.set(first.id, first);
  }

  async queued() {
    const row = await this.threads.findOne(this.owner, {
      projection: { queue: 1 },
    });
    if (!row) throw new Error("Thread lease lost");
    for (const input of row.queue) this.inputs.set(input.id, input);
    return row.queue;
  }

  // A rejected request never reached inference. Restore only its newly
  // appended user messages. Keep completed tool outputs and concurrent sends.
  async requeueRejected(ids: string[]) {
    const pending = ids.flatMap((id) => this.inputs.get(id) ?? []);
    if (!pending.length) return;
    const result = await this.threads.updateOne(this.owner, {
      $pull: { items: { id: { $in: pending.map((p) => p.id) } } },
      $push: { queue: { $each: pending, $position: 0 } },
      $inc: { revision: 1 },
      $currentDate: { updatedAt: true },
    });
    if (!result.matchedCount) throw new Error("Thread lease lost");
  }

  override async appendApiItems<T>(
    id: string,
    items: Content.LlmProviderApiItem<T>[],
  ) {
    if (id !== this.owner._id) throw new Error("Wrong thread for this lease");
    if (!items.length) return;
    // Only acknowledge user IDs present in this exact append. An unrelated
    // tool result or a concurrent arrival must not drain the queue.
    const ids = items
      .filter((item) => this.inputs.has(item.id) && !item.isGenerated)
      .map((item) => item.id);
    const result = await this.threads.updateOne(this.owner, {
      $push: { items: { $each: items } },
      ...(ids.length && { $pull: { queue: { id: { $in: ids } } } }),
      $inc: { revision: 1 },
      $currentDate: { updatedAt: true },
    });
    if (!result.matchedCount) throw new Error("Thread lease lost");
    await super.appendApiItems(id, items);
  }
}

export type TurnStorage = {
  contentStorage: Content.ContentStorageAdapter;
  statusStorage: Status.StatusStorageAdapter;
  queued: () => Promise<Pending[]>;
  requeueRejected: (ids: string[]) => Promise<void>;
};

export class MongoLoopStorage {
  readonly threads: Collection<MongoThread>;

  constructor(db: Db) {
    this.threads = db.collection<MongoThread>("threads");
  }

  async enqueue(id: string, title: string, message: Pending) {
    const filter = {
      _id: id,
      "items.id": { $ne: message.id },
      "queue.id": { $ne: message.id },
    };
    const update = {
      $setOnInsert: { title, items: [], execution: initialStatus },
      $push: { queue: message },
      $inc: { revision: 1 },
      $currentDate: { updatedAt: true as const },
    };
    try {
      await this.threads.updateOne(filter, update, { upsert: true });
    } catch (error) {
      // Two first sends can race to insert. Retrying without upsert also
      // makes a repeated client message ID a no-op, even after completion.
      if (!(error instanceof MongoServerError && error.code === 11000))
        throw error;
      await this.threads.updateOne(filter, update);
    }
  }

  async runNext(id: string, execute: (storage: TurnStorage) => Promise<void>) {
    const token = randomUUID();
    const owner = { _id: id, "lease.token": token };
    const expiresAt = () => new Date(Date.now() + leaseMs);
    const thread = await this.threads.findOneAndUpdate(
      { _id: id, "queue.0": { $exists: true }, lease: { $exists: false } },
      {
        $set: { lease: { token, expiresAt: expiresAt() } },
        $inc: { revision: 1 },
      },
      { returnDocument: "after" },
    );
    if (!thread) return false;

    const renew = setInterval(() => {
      this.threads
        .updateOne(owner, { $set: { "lease.expiresAt": expiresAt() } })
        .catch(() => console.error("Could not renew thread lease", id));
    }, leaseMs / 3);

    // The loop's markStarted/markEnded callbacks are synchronous. Buffer
    // them in its memory adapter and persist the final status at release.
    const statusStorage = new MemoryStatusStorage();
    const state = statusStorage.getThread(id);
    state.llmExecutionStatus = thread.execution;
    // Only this lease can be running. A stale start timestamp left by an
    // interrupted worker must not prevent the next wake from making progress.
    if (thread.execution.lastStarted > thread.execution.lastEnded) {
      statusStorage.markEnded(id, Status.ExecutionResult.Error);
    }
    state.userMessageQueue = [thread.queue[0]];
    const contentStorage = new MongoContentStorage(
      this.threads,
      owner,
      thread.items,
      thread.queue[0],
    );
    try {
      await execute({
        contentStorage,
        statusStorage,
        queued: () => contentStorage.queued(),
        requeueRejected: (ids) => contentStorage.requeueRejected(ids),
      });
    } catch (error) {
      statusStorage.markEnded(id, Status.ExecutionResult.Error);
      throw error;
    } finally {
      clearInterval(renew);
      await this.threads.updateOne(owner, {
        $unset: { lease: "" },
        $set: { execution: state.llmExecutionStatus },
        $inc: { revision: 1 },
        $currentDate: { updatedAt: true },
      });
    }
    return true;
  }

  async recover() {
    // Do not silently repeat a provider or tool call after a process crash.
    await this.threads.updateMany(
      { "lease.expiresAt": { $lte: new Date() } },
      {
        $unset: { lease: "" },
        $set: {
          "execution.lastResult": Status.ExecutionResult.Error,
          "execution.lastEnded": Date.now(),
        },
        $inc: { revision: 1 },
        $currentDate: { updatedAt: true },
      },
    );
    return this.threads.distinct("_id", {
      "queue.0": { $exists: true },
      lease: { $exists: false },
    });
  }
}
