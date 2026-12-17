import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTrace } from "../src/trace.ts";

test("private append-only traces roll over at local midnight and sanitize text", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "voice-trace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "traces");
  let time = new Date(2026, 11, 31, 23, 59, 59);
  const trace = createTrace(dir, () => time);
  trace.write("backend.input", {
    latest_user_speech: "first\nsecond",
    context: [
      [0, "user", "sk-"],
      [20, "user", "split-key"],
    ],
  });
  trace.write("tool.result", {
    result: {
      stdout:
        "password='pass here'\nAuthorization: Bearer never-save\nOPENAI_API_KEY=unknown\nsk-secret123456789\nhttps://u:pw@example.org",
      stderr: "a".repeat(20000),
    },
  });
  time = new Date(2027, 0, 1, 0, 0, 0);
  trace.write("live.closed");
  await trace.flush();
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ["2026-12-31.jsonl", "2027-01-01.jsonl"]);
  const first = join(dir, files[0]);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(first)).mode & 0o777, 0o600);
  const text = await readFile(first, "utf8");
  assert.doesNotMatch(
    text,
    /split-key|pass here|Authorization|never-save|unknown|secret123|u:pw/,
  );
  const rows = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].latest_user_speech, "first\nsecond");
  assert.equal(rows[1].result.stderr.length, 12288);
  assert.equal(
    JSON.parse(await readFile(join(dir, files[1]), "utf8")).run,
    rows[0].run,
  );
});

test("a failed trace write does not reject or repeatedly warn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "voice-trace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "file");
  await writeFile(path, "untouched");
  const warn = t.mock.method(console, "error", () => {});
  const trace = createTrace(path);
  trace.write("first");
  trace.write("second");
  await trace.flush();
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(await readFile(path, "utf8"), "untouched");
});

test("new request and response fields redact nested secrets without losing safe model data", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "voice-fields-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const trace = createTrace(dir, () => new Date(2026, 11, 17));
  trace.write("backend.request", {
    body: {
      instructions:
        "Keep this instruction.\n-----BEGIN PRIVATE KEY-----\ndummybytes\n-----END PRIVATE KEY-----",
      headers: { "X-Test": "private-header" },
      input: [
        {
          role: "user",
          content: JSON.stringify({
            latest_user_speech: "ordinary request",
            context: [
              [100, "user", "sk-"],
              [120, "user", "split-secret"],
            ],
          }),
        },
        {
          type: "reasoning",
          content: "never-expose",
          encrypted_content: "never-encrypted",
        },
        {
          type: "function_call",
          arguments: JSON.stringify({
            text: 'password="unsafe value"',
            token: "sensitive-field",
            nested: { api_key: "unsafe-api" },
          }),
        },
        {
          type: "function_call_output",
          output: JSON.stringify({
            stdout: "Cookie: sensitive-session\nnormal output",
            stderr: "Bearer fake-secret",
          }),
        },
        {
          type: "function_call_output",
          output: "Long guide " + "x".repeat(13000),
        },
      ],
      tools: [{ name: "bash", parameters: { type: "object" } }],
    },
  });
  trace.write("backend.response", {
    output: [
      { type: "message", content: [{ type: "output_text", text: "visible" }] },
    ],
    usage: { input_tokens: 42 },
  });
  trace.write("live.connect", {
    request: {
      session: {
        audio: { format: { rate: 24000 }, output: { voice: "echo" } },
      },
    },
  });
  await trace.flush();
  const text = await readFile(join(dir, "2026-12-17.jsonl"), "utf8");
  assert.doesNotMatch(
    text,
    /dummybytes|split-secret|sensitive-|unsafe|never-|private-header|fake-secret/,
  );
  const [req, res, live] = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.match(req.body.instructions, /Keep this instruction/);
  assert.equal(
    JSON.parse(req.body.input[0].content).latest_user_speech,
    "ordinary request",
  );
  assert.equal(JSON.parse(req.body.input[0].content).context, "[redacted]");
  assert.match(JSON.parse(req.body.input[3].output).stdout, /normal output/);
  assert.match(req.body.input[4].output, /\[clipped\]$/);
  assert.equal(res.output[0].content[0].text, "visible");
  assert.equal(res.usage.input_tokens, 42);
  assert.equal(live.request.session.audio.output.voice, "echo");
});
