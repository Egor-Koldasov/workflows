import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { clean } from "../../core/src/telemetry.ts";
import type { Grade, Trial } from "./types.ts";

// clean() recursively walks plain objects. Add BSON dates afterwards.
export function runRecord<T extends { _id: string }>(metadata: T) {
  return {
    ...clean(metadata, true),
    at: new Date(),
    lockSha256: createHash("sha256")
      .update(readFileSync(new URL("../../package-lock.json", import.meta.url)))
      .digest("hex"),
  };
}
export type Sample = Trial & {
  _id: string;
  run: string;
  repeat: number;
  trace?: string;
  ms: number;
  version: number;
};
export type Result = Grade & {
  trial: string;
  run: string;
  batch: string;
  version: number;
  at: Date;
  source: string;
  caseId: string;
  candidate: string;
  suite: string;
  repeat: number;
};

// Never silently mix two grader versions after an interrupted regrade.
export function latestComplete(grades: Result[], ids: string[]) {
  const batches = new Map<string, Map<string, Result>>();
  for (const g of grades) {
    if (!batches.has(g.batch)) batches.set(g.batch, new Map());
    batches.get(g.batch)!.set(g.trial, g);
  }
  const sorted = [...batches.values()];
  return (
    sorted.find((b) => ids.every((id) => b.has(id))) ??
    sorted[0] ??
    new Map<string, Result>()
  );
}
