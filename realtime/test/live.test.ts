import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTrace } from "../src/trace.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import OpenAI from "openai";
import { WebSocketServer } from "ws";
import { startLive, transcript } from "../src/live.ts";
import { delegate } from "../src/backend.ts";

const speech = (start_ms: number, delta: string) => ({
  type: "session.input_transcript.delta" as const,
  event_id: String(start_ms),
  start_ms,
  end_ms: start_ms + 200,
  delta,
});
const task = (id: string, offset_ms: number) => ({
  type: "session.delegation.created",
  delegation: { id, target: "client" },
  offset_ms,
});

test("delegations consume only fresh user speech through their timestamp", () => {
  const log = transcript();
  log.add({
    ...speech(0, "Run something"),
    type: "session.output_transcript.delta",
  });
  assert.equal(log.take("assistant", 0), undefined);
  log.add(speech(200, "Old request"));
  log.add(speech(4400, "echo"));
  log.add(speech(4600, " pineapple"));
  log.add(speech(5200, "new request"));
  assert.equal(log.take("first", 4600)?.latest_user_speech, "echo pineapple");
  assert.equal(log.take("duplicate", 5000), undefined);
  assert.equal(log.take("first", 5200), undefined);
  assert.equal(log.take("second", 5200)?.latest_user_speech, "new request");
});

test(
  "Live keeps duplex audio flowing during one backend job and retires an old voice",
  { timeout: 5000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "voice-session-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const trace = createTrace(dir, () => new Date(2026, 11, 22));
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const client = new OpenAI({
      apiKey: "test",
      fetch: async () =>
        Response.json({
          object: "response",
          id: "resp1",
          status: "completed",
          usage: { total_tokens: 25 },
          output: [
            { type: "reasoning", encrypted_content: "hidden_blob" },
            {
              type: "function_call",
              call_id: "print1",
              name: "echo_text",
              arguments: JSON.stringify({ text: "terminal only" }),
              status: "completed",
            },
          ],
        }),
      baseURL: `http://127.0.0.1:${address.port}/v1`,
    });
    const events: {
      type: string;
      session?: { model: string; audio: { output: { voice: string } } };
    }[] = [];
    const canceled: string[] = [];
    const ids = new Set<string>();
    let cues = 0;
    const printed: string[] = [];
    const audio: string[] = [];
    const voices: string[] = [];
    let jobs = 0,
      clears = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.on("connection", (ws) =>
      ws.on("message", (raw) => {
        const e = JSON.parse(raw.toString());
        if (e.type === "session.thinking.append" && e.content === "") {
          assert.ok(e.event_id && !ids.has(e.event_id));
          ids.add(e.event_id);
          canceled.push(e.delegation_id);
          return;
        }
        events.push(e);
        if (e.type === "session.start")
          ws.send(
            JSON.stringify({
              type: "session.started",
              session: { ...e.session, id: "live1" },
            }),
          );
        if (e.type === "session.close") {
          ws.send(
            JSON.stringify({
              type: "session.output_audio.delta",
              delta: Buffer.from("stale").toString("base64"),
            }),
          );
          ws.send(JSON.stringify({ type: "session.closed" }));
        }
      }),
    );
    const live = startLive(
      client,
      "echo",
      {
        trace: trace.write,
        ready: (v) => voices.push(v),
        audio: (b) => audio.push(b.toString()),
        cue: () => cues++,
        clear: () => clears++,
        error: assert.fail,
      },
      async (_client, _voice, _data, signal, options) => {
        jobs++;
        if (jobs === 1) {
          await gate;
          assert.equal(signal.aborted, false);
          return { content: "done" };
        }
        if (jobs === 2)
          return delegate(client, _voice, _data, signal, {
            ...options,
            print: (text) => printed.push(text),
          });
        if (jobs === 3)
          throw Object.assign(new Error("private_error_detail"), {
            status: 503,
          });
        return { voice: "cedar", content: "switch" };
      },
    );
    t.after(() => {
      live.close();
      for (const ws of server.clients) ws.terminate();
      server.close();
    });
    async function until(check: () => boolean) {
      while (!check()) await delay(5, undefined, { signal: t.signal });
    }
    await until(() => voices.length === 1);
    assert.equal(events[0].session?.model, "gpt-live-1.1");
    assert.equal(events[0].session?.audio.output.voice, "echo");
    const [ws] = server.clients;
    const send = (event: object) => ws.send(JSON.stringify(event));

    send({
      type: "session.output_audio.delta",
      delta: Buffer.from("hi").toString("base64"),
    });
    await until(() => audio.length === 1);
    assert.equal(cues, 0);
    audio.length = 0;
    send(task("empty", 0));
    await until(() => canceled.length === 1);
    assert.equal(cues, 0);
    assert.equal(jobs, 0);
    send(speech(10, "run echo pineapple"));
    send(task("one", 200));
    send(task("one", 200));
    send(task("repeat", 400));
    await until(() => jobs === 1 && canceled.length === 4);
    assert.equal(cues, 1);
    live.append(Buffer.from("mic"));
    send(speech(600, "right"));
    send({
      type: "session.output_audio.delta",
      delta: Buffer.from("playing").toString("base64"),
    });
    await until(() => audio.length === 1 && events.length === 2);
    assert.equal(events[1].type, "session.input_audio.append");
    assert.equal(clears, 0);
    release();
    await until(() => events.length === 3);
    assert.deepEqual(events[2], {
      type: "session.commentary.append",
      delegation_id: "one",
      content: "done",
    });
    send({
      type: "session.output_audio.delta",
      delta: Buffer.from("done").toString("base64"),
    });
    send({ ...speech(1000, "Done."), type: "session.output_transcript.delta" });
    send(speech(4000, "Print in terminal"));
    send(task("print", 4000));
    send(task("print", 4000));
    await until(() => events.length === 4);
    assert.deepEqual(printed, ["terminal only\n"]);
    assert.equal(events[3].type, "session.thinking.append");
    assert.doesNotMatch(JSON.stringify(events), /terminal only/);
    send(speech(5000, "simulate error"));
    send(task("failure", 5000));
    await until(() => events.length === 5);
    send(speech(6000, "switch to cedar"));
    send(task("two", 6000));
    await until(() => voices.length === 2);
    assert.deepEqual(voices, ["echo", "cedar"]);
    assert.deepEqual(audio, ["playing", "done"]);
    assert.equal(jobs, 4);
    assert.equal(cues, 4);
    assert.deepEqual(canceled, [
      "empty",
      "one",
      "one",
      "repeat",
      "print",
      "print",
      "failure",
      "two",
    ]);
    assert.equal(clears, 1);
    live.close();
    await until(() => server.clients.size === 0);
    assert.equal(events.filter((e) => e.type === "session.close").length, 2);
    await trace.flush();
    const contents = await readFile(join(dir, "2026-12-22.jsonl"), "utf8");
    assert.doesNotMatch(
      contents,
      /private_error_detail|hidden_blob|cGxheWluZw==|bWlj/,
    );
    const rows = contents
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const connect = rows.find((r) => r.event === "live.connect");
    const first = rows.filter((r) => r.delegation === "one");
    assert.equal(first[0].event, "live.update");
    assert.equal(first[0].content, "");
    assert.ok(first.findIndex((r) => r.event === "backend.input") > 0);
    assert.deepEqual(
      connect.request,
      events.find((e) => e.type === "session.start"),
    );
    const started = rows.find((r) => r.event === "live.started");
    assert.equal(started.connection, connect.connection);
    assert.equal(
      started.configuration.instructions,
      connect.request.session.instructions,
    );
    assert.equal(started.configuration.audio.output.voice, "echo");
    assert.ok(
      rows.some(
        (r) =>
          r.event === "live.update" &&
          r.type === "session.thinking.append" &&
          r.delegation === "print",
      ),
    );
    assert.ok(rows.some((r) => r.event === "live.close"));
    const returned = rows.find((r) => r.event === "backend.response");
    assert.deepEqual(returned.output[0], { type: "reasoning", omitted: true });
    assert.equal(returned.output[1].name, "echo_text");
    const input = rows.find(
      (r) => r.event === "backend.input" && r.delegation === "print",
    );
    assert.equal(input.session, "live1");
    assert.equal(input.latest_user_speech, "Print in terminal");
    assert.equal(input.previous_result, "done");
    assert.deepEqual(input.context.at(-1), [1000, "assistant", "Done."]);
    assert.ok(
      rows.some((r) => r.speaker === "assistant" && r.text === "Done."),
    );
    assert.ok(
      rows.some(
        (r) => r.speaker === "user" && r.text.includes("Print in terminal"),
      ),
    );
    assert.ok(
      rows.some(
        (r) =>
          r.event === "tool.call" &&
          r.call === "print1" &&
          r.delegation === "print",
      ),
    );
    assert.ok(
      rows.some((r) => r.event === "backend.final" && r.content === "done"),
    );
    assert.ok(
      rows.some((r) => r.event === "backend.error" && r.status === 503),
    );
  },
);

test("a repeated Bash command in a tool chain runs only once", async () => {
  let calls = 0;
  const client = new OpenAI({
    apiKey: "test",
    fetch: async () =>
      Response.json({
        status: "completed",
        output: [
          {
            type: "function_call",
            name: "bash",
            call_id: "c",
            status: "completed",
            arguments: '{"command":"echo pineapple"}',
          },
        ],
      }),
  });
  const result = await delegate(
    client,
    "echo",
    "run echo pineapple",
    new AbortController().signal,
    {
      run: async () => {
        calls++;
        return { stdout: "pineapple" };
      },
    },
  );
  assert.equal(calls, 1);
  assert.match(result.content, /duplicate/);
});
