import { randomUUID } from "node:crypto";
import {
  MongoNetworkError,
  MongoServerSelectionError,
  MongoServerError,
  MongoError,
  type Db,
  type Collection,
} from "mongodb";
import { setTimeout as delay } from "node:timers/promises";
import type { Prompt, Usage } from "./model.ts";
import { clean, event, timed } from "./telemetry.ts";

export type Input = { id: string; text: string; submitted?: boolean };
export type RecordEntry = {
  id: string;
  turn: string;
  kind: "config" | "checkpoint" | "input" | "assistant" | "result";
  messages: Prompt;
  prompt?: string;
  inputs?: Input[];
  usage?: Usage;
  finish?: string;
};
export type Head = {
  _id: string;
  revision: number;
  queue: Input[];
  seen: string[];
  log: string[];
  paused?: boolean;
  lease?: { turn: string; until: Date };
  status: "idle" | "running" | "stopped" | "failed";
  problem?: string;
};
type Chunk = {
  _id: string;
  owner: string;
  record: string;
  index: number;
  count: number;
  bytes: Buffer;
};
// Use the database clock both to acquire a lease and to fence late writes.
const deadline = { $add: ["$$NOW", 45_000] };
const expired = { $expr: { $lte: ["$lease.until", "$$NOW"] } };
const fence = (owner: string, turn: string) => ({
  _id: owner,
  "lease.turn": turn,
  $expr: { $gt: ["$lease.until", "$$NOW"] },
});
const runnable = { "queue.0": { $exists: true }, paused: { $ne: true } };

// For idempotent initialization and fenced release only. Never retry a turn.
export async function retryDatabase<T>(
  operation: string,
  run: () => Promise<T>,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (
        attempt >= 6 ||
        !(
          error instanceof MongoNetworkError ||
          error instanceof MongoServerSelectionError ||
          (error instanceof MongoError &&
            error.hasErrorLabel("RetryableWriteError"))
        )
      )
        throw error;
      const ms = 500 * 2 ** attempt;
      event("workflows.mongo.retry", "Retrying database operation", {
        operation,
        attempt: attempt + 1,
        ms,
      });
      await delay(ms);
    }
  }
}

// Immutable payload chunks come first. A single fenced write publishes the
// record and acknowledges its queued inputs. Orphan chunks are never read.
export class Journal {
  readonly heads: Collection<Head>;
  readonly chunks: Collection<Chunk>;
  constructor(db: Db) {
    this.heads = db.collection("agent_sessions");
    this.chunks = db.collection("agent_entries");
  }
  async init() {
    await retryDatabase("createIndex", () =>
      this.chunks.createIndex(
        { owner: 1, record: 1, index: 1 },
        { unique: true },
      ),
    );
  }
  async enqueue(owner: string, raw: Input) {
    const input = clean(raw);
    const filter = { _id: owner, seen: { $ne: input.id } };
    const update = {
      $unset: { paused: "" as const },
      $setOnInsert: { log: [], status: "idle" as const },
      $push: { queue: input, seen: input.id },
      $inc: { revision: 1 },
    };
    try {
      await this.heads.updateOne(filter, update, { upsert: true });
    } catch (e) {
      if (!(e instanceof MongoServerError && e.code === 11000)) throw e;
      await this.heads.updateOne(filter, update);
    }
    event("workflows.queue.received", "Message received", { owner, input });
  }
  // One projected startup cursor, including leases left by a previous process.
  discover() {
    return this.heads.find(
      { $or: [runnable, { lease: { $exists: true } }] },
      {
        projection: { _id: 1 },
        batchSize: 64,
      },
    );
  }
  // A missed claim may mean another worker is alive, or a send raced the claim.
  work(owner: string) {
    return this.heads.findOne<{
      turn?: string;
      waitMs?: number;
      queued: boolean;
    }>(
      { _id: owner, $or: [runnable, { lease: { $exists: true } }] },
      {
        projection: {
          turn: "$lease.turn",
          waitMs: { $subtract: ["$lease.until", "$$NOW"] },
          queued: {
            $and: [
              { $gt: [{ $size: "$queue" }, 0] },
              { $ne: ["$paused", true] },
            ],
          },
        },
      },
    );
  }
  async interrupt(owner: string, turn: string) {
    const result = await this.heads.updateOne(
      { _id: owner, "lease.turn": turn, ...expired },
      {
        $unset: { lease: "" },
        $inc: { revision: 1 },
        $set: {
          status: "failed",
          problem: "Interrupted worker. Previous actions may have completed.",
        },
      },
    );
    if (result.matchedCount)
      event(
        "workflows.queue.interrupted",
        "Expired worker marked interrupted",
        { owner, turn },
      );
    return !!result.matchedCount;
  }
  async claim(owner: string, turn: string) {
    const head = await this.heads.findOneAndUpdate(
      {
        _id: owner,
        ...runnable,
        $or: [{ lease: { $exists: false } }, expired],
      },
      [
        {
          $set: {
            lease: { turn: { $literal: turn }, until: deadline },
            status: "running",
            revision: { $add: ["$revision", 1] },
          },
        },
        { $unset: "problem" },
      ],
      { returnDocument: "after" },
    );
    if (head)
      event("workflows.queue.claim", "Claimed queued work", {
        owner,
        turn,
        until: head.lease?.until.toISOString(),
      });
    return head;
  }
  async owned(owner: string, turn: string) {
    const head = await this.heads.findOne(fence(owner, turn));
    if (!head) throw Error("Lease lost");
    return head;
  }
  async renew(owner: string, turn: string) {
    const result = await this.heads.updateOne(fence(owner, turn), [
      { $set: { "lease.until": deadline } },
    ]);
    if (!result.matchedCount) throw Error("Lease lost");
  }
  async release(
    owner: string,
    turn: string,
    status: Head["status"],
    problem?: string,
    restore: Input[] = [],
    paused = false,
  ) {
    const update = await this.heads.updateOne(fence(owner, turn), {
      $unset: { lease: "" },
      $inc: { revision: 1 },
      $set: { status, paused, ...(problem && { problem }) },
      ...(restore.length && {
        $push: {
          queue: {
            $each: restore.map((input) => ({ ...input, submitted: true })),
            $position: 0,
          },
        },
      }),
    });
    event("workflows.queue.release", "Worker released", {
      owner,
      turn,
      status,
      problem,
      restored: restore.length,
      matched: update.matchedCount,
    });
    if (!update.matchedCount) throw Error("Lease lost");
  }
  async append(
    owner: string,
    turn: string,
    entry: Omit<RecordEntry, "id" | "turn">,
  ) {
    return timed(
      "workflows.db.append",
      { "workflows.entry": entry.kind },
      async () => {
        // Already-submitted queue entries only wake a pending provider step.
        const record: RecordEntry = clean({
          ...entry,
          ...(entry.inputs && {
            inputs: entry.inputs.filter((input) => !input.submitted),
          }),
          turn,
          id: randomUUID(),
        });
        const data = Buffer.from(JSON.stringify(record));
        const size = 4 * 1024 * 1024;
        const count = Math.ceil(data.length / size);
        await this.chunks.insertMany(
          Array.from({ length: count }, (_, index) => ({
            _id: randomUUID(),
            owner,
            record: record.id,
            index,
            count,
            bytes: data.subarray(index * size, (index + 1) * size),
          })),
        );
        const ids = entry.inputs?.map((i) => i.id) ?? [];
        const update = await this.heads.updateOne(fence(owner, turn), {
          $push: { log: record.id },
          $inc: { revision: 1 },
          ...(ids.length && { $pull: { queue: { id: { $in: ids } } } }),
        });
        if (!update.matchedCount) throw Error("Lease lost");
        event("workflows.history.append", "Published history entry", {
          owner,
          record,
          bytes: data.length,
          count,
        });
        return record;
      },
    );
  }
  async load(head: Head): Promise<RecordEntry[]> {
    return timed(
      "workflows.db.load",
      { "workflows.user": head._id },
      async () => {
        const groups = new Map<string, Chunk[]>();
        const rows = this.chunks.find(
          { owner: head._id, record: { $in: head.log } },
          { promoteBuffers: true },
        );
        for await (const row of rows) {
          const group = groups.get(row.record) ?? [];
          group.push(row);
          groups.set(row.record, group);
        }
        const records = head.log.map((id) => {
          const pieces = groups.get(id)?.sort((a, b) => a.index - b.index);
          if (
            !pieces ||
            pieces.some((p, i) => p.count !== pieces.length || p.index !== i)
          )
            throw Error("Incomplete journal");
          const record = JSON.parse(
            Buffer.concat(pieces.map((p) => p.bytes)).toString(),
          ) as RecordEntry;
          if (record.id !== id) throw Error("Incorrect journal entry");
          return record;
        });
        event("workflows.history.read", "Loaded journal", {
          revision: head.revision,
          records: records.length,
        });
        return records;
      },
    );
  }
}
