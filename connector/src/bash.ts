import { spawn } from "node:child_process";
import { z } from "zod";
import type { Outcome } from "./protocol.ts";
import { clean } from "../../core/src/telemetry.ts";

export const bash = {
  name: "bash",
  description:
    "Run a Bash command on this connected device as its OS user, in the connector working directory. No interactive input. Use only for requested work. Avoid credentials and destructive operations. Output includes stdout, stderr, exit code and termination reason. Timeout 30s by default, 120s maximum. Output over 1 MiB terminates the command.",
  inputSchema: {
    type: "object" as const,
    properties: {
      command: { type: "string", minLength: 1, maxLength: 64000 },
      timeoutMs: { type: "integer", minimum: 100, maximum: 120000 },
    },
    required: ["command"],
    additionalProperties: false,
  },
};
const args = z.strictObject({
  command: z.string().min(1).max(64000),
  timeoutMs: z.number().int().min(100).max(120000).default(30000),
});
export async function runBash(
  input: unknown,
  signal: AbortSignal,
): Promise<Outcome> {
  const parsed = args.safeParse(input);
  if (!parsed.success || signal.aborted)
    return { error: "Invalid or canceled Bash request." };
  const { command, timeoutMs } = parsed.data;
  const env = Object.fromEntries(
    ["HOME", "PATH", "LANG", "USER", "TMPDIR", "SHELL"].map((k) => [
      k,
      process.env[k],
    ]),
  );
  return new Promise((resolve) => {
    const proc = spawn("/bin/bash", ["--noprofile", "--norc", "-c", command], {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let reason = "",
      bytes = 0;
    const out: Buffer[] = [],
      err: Buffer[] = [];
    function terminate(why: string) {
      if (reason) return;
      reason = why;
      if (proc.pid)
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {}
    }
    const abort = () => terminate("Canceled");
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => terminate("Timed out"), timeoutMs);
    function collect(list: Buffer[], b: Buffer) {
      bytes += b.length;
      if (bytes > 1024 * 1024)
        terminate("Output exceeded 1 MiB. Incomplete result.");
      else list.push(b);
    }
    proc.stdout.on("data", (b) => collect(out, b));
    proc.stderr.on("data", (b) => collect(err, b));
    proc.on("error", () => {
      reason = "Unable to launch Bash";
    });
    proc.once("close", (exitCode, exitSignal) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve({
        content: [],
        isError: exitCode !== 0 || !!reason,
        structuredContent: clean({
          stdout: Buffer.concat(out).toString(),
          stderr: Buffer.concat(err).toString(),
          exitCode,
          exitSignal,
          reason,
        }),
      });
    });
  });
}
