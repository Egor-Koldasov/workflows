import { randomUUID } from "node:crypto";
import { MongoServerError, type Db, type Collection } from "mongodb";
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
const until = () => new Date(Date.now() + 45000);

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
    await this.chunks.createIndex(
      { owner: 1, record: 1, index: 1 },
      { unique: true },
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
  async pending() {
    const recovered = await this.heads.updateMany(
      { "lease.until": { $lte: new Date() } },
      {
        $unset: { lease: "" },
        $inc: { revision: 1 },
        $set: {
          status: "failed",
          problem: "Interrupted worker. Previous actions may have completed.",
        },
      },
    );
    const ids = await this.heads.distinct("_id", {
      "queue.0": { $exists: true },
      lease: { $exists: false },
      paused: { $ne: true },
    });
    event("workflows.queue.scan", "Queue recovery check", {
      recovered: recovered.modifiedCount,
      ids,
    });
    return ids;
  }
  async claim(owner: string, turn: string) {
    return this.heads.findOneAndUpdate(
      {
        _id: owner,
        "queue.0": { $exists: true },
        lease: { $exists: false },
        paused: { $ne: true },
      },
      {
        $set: { lease: { turn, until: until() }, status: "running" },
        $unset: { problem: "" },
        $inc: { revision: 1 },
      },
      { returnDocument: "after" },
    );
  }
  async owned(owner: string, turn: string) {
    const head = await this.heads.findOne({
      _id: owner,
      "lease.turn": turn,
      "lease.until": { $gt: new Date() },
    });
    if (!head) throw Error("Lease lost");
    return head;
  }
  async renew(owner: string, turn: string) {
    const result = await this.heads.updateOne(
      { _id: owner, "lease.turn": turn, "lease.until": { $gt: new Date() } },
      { $set: { "lease.until": until() } },
    );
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
    const update = await this.heads.updateOne(
      { _id: owner, "lease.turn": turn },
      {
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
      },
    );
    event("workflows.queue.release", "Worker released", {
      owner,
      turn,
      status,
      problem,
      restored: restore.length,
      matched: update.matchedCount,
    });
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
        const update = await this.heads.updateOne(
          {
            _id: owner,
            "lease.turn": turn,
            "lease.until": { $gt: new Date() },
          },
          {
            $push: { log: record.id },
            $inc: { revision: 1 },
            ...(ids.length && { $pull: { queue: { id: { $in: ids } } } }),
          },
        );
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
