import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { finished } from "node:stream/promises";
import { GridFSBucket, type Db } from "mongodb";
import { MemoryContentStorage } from "../../core/src/db/memory/memory-storage.ts";
import type { LlmLoopContentStorage as Content } from "../../core/src/design/storage.ts";

type Item = Content.LlmProviderApiItem<unknown>;
type Reference = { type: "stored_result"; call_id: string; file: string };

// The leased thread is one BSON document. Keep bulky tool results in GridFS,
// publishing their immutable filenames only after the uploads finish. The
// existing append still owns ordering, lease checks and queue acknowledgement.
export class History {
  private bucket: GridFSBucket;
  constructor(
    db: Db,
    private threadId: string,
  ) {
    this.bucket = new GridFSBucket(db, {
      bucketName: "threadResults",
      chunkSizeBytes: 1024 * 1024,
    });
  }

  private async store(item: Item): Promise<Item> {
    const data = item.providerApiData as { type: string; call_id: string };
    if (data.type !== "function_call_output") return item;
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json) < 8192) return item;
    const file = randomUUID();
    const upload = this.bucket.openUploadStream(this.filename(item, file));
    await finished(upload.end(json));
    return {
      ...item,
      providerApiData: {
        type: "stored_result",
        call_id: data.call_id,
        file,
      } satisfies Reference,
    };
  }

  private filename(item: Item, file: string) {
    return JSON.stringify([this.threadId, item.id, file]);
  }

  async load(items: Item[], full = true): Promise<Item[]> {
    const result: Item[] = [];
    for (const item of items) {
      const data = item.providerApiData as Reference;
      if (data.type !== "stored_result") {
        result.push(item);
        continue;
      }
      const providerApiData = full
        ? JSON.parse(
            await text(
              this.bucket.openDownloadStreamByName(
                this.filename(item, data.file),
              ),
            ),
          )
        : {
            type: "function_call_output",
            call_id: data.call_id,
            output: "Large tool result available in JSON view.",
          };
      if (
        providerApiData.type !== "function_call_output" ||
        providerApiData.call_id !== data.call_id
      )
        throw Error("Inconsistent stored result");
      result.push({ ...item, providerApiData });
    }
    return result;
  }

  async forTurn(
    storage: Content.ContentStorageAdapter,
  ): Promise<Content.ContentStorageAdapter> {
    const memory = new MemoryContentStorage();
    memory.apiItems.set(
      this.threadId,
      await this.load(await storage.getApiItems(this.threadId)),
    );
    return {
      getApiItems: memory.getApiItems.bind(memory),
      onApiItemsAppended: memory.onApiItemsAppended.bind(memory),
      appendApiItems: async (id, items) => {
        const stored: Item[] = [];
        for (const item of items) stored.push(await this.store(item));
        await storage.appendApiItems(id, stored);
        await memory.appendApiItems(id, items);
      },
    };
  }
}
