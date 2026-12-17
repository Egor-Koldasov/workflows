import { redactor } from "./redact.ts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Trace = (event: string, fields?: Record<string, unknown>) => void;

// Callers select model-facing fields. Never serialize SDK objects, headers or raw audio.
const secrets = Object.entries(process.env)
  .filter(
    ([key, v]) =>
      v &&
      v.length >= 6 &&
      /(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY)$/i.test(key),
  )
  .map(([, v]) => v!);
const safeField = redactor(secrets);

export const traceDirectory = fileURLToPath(
  new URL("../traces", import.meta.url),
);

export function createTrace(
  directory = traceDirectory,
  now = () => new Date(),
) {
  directory = resolve(directory);
  const run = randomUUID();
  let pending = Promise.resolve();
  let warned = false;
  let initialized = false;
  const write: Trace = (event, fields) => {
    const date = now();
    pending = pending
      .then(async () => {
        const local = new Date(
          date.getTime() - date.getTimezoneOffset() * 60000,
        );
        const path = join(
          directory,
          local.toISOString().slice(0, 10) + ".jsonl",
        );
        const line = JSON.stringify(
          { time: date.toISOString(), run, event, ...fields },
          safeField,
        );
        if (!initialized) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          if (!(await lstat(directory)).isDirectory())
            throw new Error("Unsafe trace directory");
          await chmod(directory, 0o700);
          initialized = true;
        }
        const file = await open(
          path,
          constants.O_CREAT |
            constants.O_WRONLY |
            constants.O_APPEND |
            constants.O_NOFOLLOW |
            constants.O_NONBLOCK,
          0o600,
        );
        try {
          await file.chmod(0o600);
          await file.appendFile(line + "\n");
        } finally {
          await file.close();
        }
      })
      .catch(() => {
        if (!warned)
          console.error("Could not write the local voice trace. Continuing.");
        warned = true;
      });
  };
  return { write, flush: () => pending };
}
