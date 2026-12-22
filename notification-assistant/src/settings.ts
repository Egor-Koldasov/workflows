import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { Db } from "mongodb";

export const patch = z.strictObject({
  openai: z
    .string()
    .trim()
    .max(512)
    .regex(/^[!-~]*$/)
    .optional(),
  linear: z
    .string()
    .trim()
    .max(512)
    .regex(/^[!-~]*$/)
    .optional(),
  model: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.-]{1,100}$/)
    .optional(),
  enabled: z.boolean().optional(),
});
export type Config = {
  openai: string;
  linear: string;
  model: string;
  enabled: boolean;
};
export function master() {
  mkdirSync(".private", { recursive: true, mode: 0o700 });
  try {
    writeFileSync(".private/key", randomBytes(32), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return readFileSync(".private/key");
}
export class Settings {
  value: Config = {
    model: "gpt-4.1-mini",
    openai: "",
    linear: "",
    enabled: false,
  };
  changed = () => {};
  private writing = Promise.resolve();
  constructor(
    private db: Db,
    private key: Buffer,
  ) {}
  async load() {
    const record = await this.db
      .collection<{ _id: string; data: string }>("settings")
      .findOne({ _id: "personal" });
    if (!record) return;
    const buf = Buffer.from(record.data, "base64");
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      buf.subarray(0, 12),
    );
    cipher.setAuthTag(buf.subarray(12, 28));
    this.value = JSON.parse(
      Buffer.concat([
        cipher.update(buf.subarray(28)),
        cipher.final(),
      ]).toString(),
    );
  }
  update(input: z.infer<typeof patch>) {
    const write = this.writing.then(async () => {
      const next = { ...this.value, ...patch.parse(input) };
      if (!next.linear) next.enabled = false;
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
      const body = Buffer.concat([
        cipher.update(JSON.stringify(next)),
        cipher.final(),
      ]);
      const data = Buffer.concat([nonce, cipher.getAuthTag(), body]).toString(
        "base64",
      );
      await this.db
        .collection<{ _id: string; data: string }>("settings")
        .replaceOne({ _id: "personal" }, { data }, { upsert: true });
      const prev = this.value;
      this.value = next;
      if (next.enabled !== prev.enabled || next.linear !== prev.linear)
        this.changed();
    });
    this.writing = write.catch(() => {});
    return write;
  }
  public() {
    const { openai, linear, model, enabled } = this.value;
    return { openai: !!openai, linear: !!linear, model, enabled };
  }
  clean(text: string) {
    for (const key of [this.value.openai, this.value.linear])
      if (key) text = text.replaceAll(key, "[hidden]");
    return text
      .replace(/\b(?:lin_api_|sk-)[\w-]{8,}/g, "[hidden]")
      .replace(
        /(authorization|password|api[_ -]?key|token)\s*["']?\s*[:=]\s*["']?(?:bearer\s+)?[^\s",}]+/gi,
        "$1=[hidden]",
      );
  }
}
