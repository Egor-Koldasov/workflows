import assert from "node:assert/strict";
import { test } from "node:test";
import { bash } from "../src/bash.ts";

const signal = new AbortController().signal;
const args = (command: string) => JSON.stringify({ command });

test(
  "Bash runs pipelines and compound commands immediately with no interactive input",
  { timeout: 3000 },
  async () => {
    const result = await bash(
      args("test ! -t 0 && printf voice | tr a-z A-Z; printf ' CLI'"),
      signal,
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "VOICE CLI");
    assert.equal(result.stderr, "");
  },
);

test("invalid commands and pre-cancelled calls never start a shell", async () => {
  for (const invalid of ["bad JSON", "{}", args(" "), args("a\0b")])
    assert.equal((await bash(invalid, signal)).error, "Invalid Bash command");
  assert.deepEqual(await bash(args("printf unexpected"), AbortSignal.abort()), {
    error: "Interrupted",
  });
});

test("Bash returns working directory, separate streams and exit code without the parent key", async () => {
  const dir = await bash(args("pwd"), signal);
  assert.equal(
    dir.stdout?.trim(),
    new URL("../../", import.meta.url).pathname.slice(0, -1),
  );
  const original = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fake-credential-for-local-test";
  try {
    const result = await bash(
      args(
        'test -z "$OPENAI_API_KEY" || exit 9; echo fake-credential-for-local-test; echo warning >&2; exit 7',
      ),
      signal,
    );
    assert.equal(result.code, 7);
    assert.equal(result.stdout, "[redacted]\n");
    assert.equal(result.stderr, "warning\n");
  } finally {
    if (original === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = original;
  }
});

test(
  "combined output is capped and an interruption stops the shell and its job",
  { timeout: 4000 },
  async () => {
    const large = await bash(args("yes x"), signal);
    assert.equal(large.error, "Output truncated");
    assert.equal(large.stdout?.length, 12288);
    const controller = new AbortController();
    const pending = bash(args("sleep 30 & wait"), controller.signal);
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    assert.equal(result.error, "Interrupted");
    assert.equal(result.signal, "SIGKILL");
  },
);
