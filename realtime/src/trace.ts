import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Trace = (event: string, fields?: Record<string, unknown>) => void;

// Only pass selected fields to the trace. Never serialize SDK requests,
// exceptions, raw audio events or complete model responses.
function redact(text: string) {
  for (const key of ["OPENAI_API_KEY", "ACCESS_TOKEN", "CONNECTOR_TOKEN"]) {
    const value = process.env[key];
    if (value) text = text.replaceAll(value, "[redacted]");
  }
  return text
    .replace(
      /(?:proxy-)?authorization["']?\s*[:=]\s*["']?[^\r\n]*/gi,
      "[redacted]",
    )
    .replace(
      /\b(?:bearer\s+|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w.+/=-]+/gi,
      "[redacted]",
    )
    .replace(
      /\b[\w-]{0,64}(?:api[_ -]?key|token|password|secret)["']?\s*(?:[:=]|\bis\b)\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[redacted]",
    )
    .replace(/(\b\w{1,24}:\/\/)[^/\s@]+@/g, "$1[redacted]@")
    .slice(0, 12288);
}

// Context entries contain individual timestamped fragments. If a credential
// spans fragments, omit the split context rather than leaking a partial credential.
function safeField(key: string, value: unknown) {
  if (/^(authorization|api[_-]?key|access_token|password|secret)$/i.test(key))
    return "[redacted]";
  if (key === "context" && Array.isArray(value)) {
    for (const speaker of ["user", "assistant"]) {
      const text = value
        .filter((row) => row[1] === speaker)
        .map((row) => row[2])
        .join("");
      if (text !== redact(text)) return "[redacted]";
    }
  }
  return typeof value === "string" ? redact(value) : value;
}

export function createTrace(
  directory = fileURLToPath(new URL("../traces/", import.meta.url)),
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
