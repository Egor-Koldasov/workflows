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
  private firstBatch = true;

  constructor(
    private threads: Collection<MongoThread>,
    private owner: { _id: string; "lease.token": string },
    private pendingId: string,
    items: Item[],
  ) {
    super();
    this.apiItems.set(owner._id, items);
  }

  override async appendApiItems<T>(
    id: string,
    items: Content.LlmProviderApiItem<T>[],
  ) {
    if (id !== this.owner._id) throw new Error("Wrong thread for this lease");
    if (!items.length) return;
    // Acknowledge the input in the same write as the first append. A crash
    // between append and the loop's confirmRunningMessages cannot replay it.
    const result = await this.threads.updateOne(this.owner, {
      $push: { items: { $each: items } },
      ...(this.firstBatch && { $pull: { queue: { id: this.pendingId } } }),
      $inc: { revision: 1 },
      $currentDate: { updatedAt: true },
    });
    if (!result.matchedCount) throw new Error("Thread lease lost");
    this.firstBatch = false;
    await super.appendApiItems(id, items);
  }
}

export type TurnStorage = {
  contentStorage: Content.ContentStorageAdapter;
  statusStorage: Status.StatusStorageAdapter;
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
    state.userMessageQueue = [thread.queue[0]];
    const contentStorage = new MongoContentStorage(
      this.threads,
      owner,
      thread.queue[0].id,
      thread.items,
    );
    try {
      await execute({ contentStorage, statusStorage });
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
        $set: { "execution.lastResult": Status.ExecutionResult.Error },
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
