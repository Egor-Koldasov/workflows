import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import OpenAI from "openai";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientEvent } from "openai/resources/live/live";
import { createAudio } from "../src/audio.ts";
import { delegate } from "../src/backend.ts";
import { startLive } from "../src/live.ts";

const call = (name: string, args: object) => ({
  type: "function_call",
  name,
  call_id: name,
  status: "completed",
  arguments: JSON.stringify(args),
});

test(
  "mute silences queued and new output across voices while input and tools stay active",
  { timeout: 5000 },
  async (t) => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const events: ClientEvent[] = [];
    let socket: WebSocket;
    server.on("connection", (ws) => {
      socket = ws;
      ws.on("message", (raw) => {
        const e = JSON.parse(raw.toString());
        events.push(e);
        if (e.type === "session.start")
          ws.send(
            JSON.stringify({ type: "session.started", session: e.session }),
          );
        if (e.type === "session.close")
          ws.send(JSON.stringify({ type: "session.closed" }));
      });
    });
    const quiet = "Now can you stay silent for a while.";
    const historyQuestion = "Did you unmute yourself?";
    const steps = [
      call("set_muted", { muted: true }),
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Output is muted." }],
      },
      call("echo_text", { text: "hidden" }),
      call("load_skill", { name: "codex-app-server" }),
      call("bash", { command: "codex-rpc thread/list '{}'" }),
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "No threads." }],
      },
      call("switch_voice", { voice: "cedar" }),
      call("set_muted", { muted: false }),
      call("echo_text", { text: "visible" }),
    ];
    const states: boolean[] = [];
    const inputs: string[] = [];
    let backendInstructions = "";
    const client = new OpenAI({
      apiKey: "test",
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      fetch: async (_, init) => {
        const body = JSON.parse(String(init?.body));
        const input = JSON.parse(body.input[0].content);
        states.push(input.output_muted);
        inputs.push(input.latest_user_speech);
        backendInstructions = body.instructions;
        return Response.json({
          object: "response",
          status: "completed",
          output: [steps.shift()],
        });
      },
    });
    const stream = await createAudio();
    const changes: boolean[] = [],
      printed: string[] = [],
      trace: string[] = [];
    let ready = 0,
      cues = 0,
      commands = 0,
      frames = 0;
    const live = startLive(
      client,
      "echo",
      {
        ready: () => ready++,
        clear: stream.clear,
        cue: () => {
          cues++;
          stream.cue();
        },
        error: assert.fail,
        audio: (block) => {
          frames++;
          stream.append(block);
        },
        trace: (event, fields) =>
          trace.push(JSON.stringify({ event, ...fields })),
        onMute: (value) => changes.push(value),
      },
      async (c, v, data, signal, options) =>
        delegate(c, v, data, signal, {
          ...options,
          print: (line) => printed.push(line),
          run: async () => {
            commands++;
            return { stdout: "[]" };
          },
        }),
    );
    t.after(() => {
      live.close();
      for (const ws of server.clients) ws.terminate();
      server.close();
      stream.close();
    });
    async function until(check: () => boolean) {
      while (!check()) await delay(5, undefined, { signal: t.signal });
    }
    const send = (e: object) => socket.send(JSON.stringify(e));
    const audio = (byte: number) =>
      send({
        type: "session.output_audio.delta",
        delta: Buffer.alloc(960, byte).toString("base64"),
      });
    let offset = 0;
    function ask(delta: string) {
      offset += 4000;
      send({
        type: "session.input_transcript.delta",
        delta,
        start_ms: offset,
        end_ms: offset + 200,
      });
      send({
        type: "session.delegation.created",
        delegation: { target: "client", id: String(offset) },
        offset_ms: offset,
      });
    }
    await until(() => ready === 1);
    audio(1);
    await until(() => frames === 1);
    const initial = events.filter((e) => e.type === "session.start")[0].session;
    assert.equal(initial.delegation?.acknowledgement_delay_ms, 800);
    assert.ok(initial.instructions?.includes(quiet));
    assert.ok(initial.instructions?.includes(historyQuestion));
    ask(quiet);
    await until(
      () =>
        changes.length === 1 &&
        events.some((e) => e.type === "session.instructions.append"),
    );
    assert.deepEqual(changes, [true]);
    assert.equal(cues, 1);
    assert.deepEqual(stream.render(), Buffer.alloc(960));
    assert.equal(inputs[0], quiet);
    assert.ok(backendInstructions.includes(quiet));
    assert.ok(backendInstructions.includes(historyQuestion));
    const pause = events.find((e) => e.type === "session.instructions.append");
    assert.match(pause?.content ?? "", /output is muted/);
    live.append(stream.capture(Buffer.alloc(960)));
    await until(() =>
      events.some((e) => e.type === "session.input_audio.append"),
    );
    audio(2);
    send({
      type: "session.output_transcript.delta",
      delta: "suppressed speech",
      start_ms: 5000,
      end_ms: 5200,
    });
    send({
      type: "session.input_transcript.delta",
      delta: "Sam, where is the notebook?",
      start_ms: 5200,
      end_ms: 5400,
    });
    ask(historyQuestion);
    ask("Print hidden");
    ask("List Codex threads");
    await until(() =>
      events.some(
        (e) =>
          e.type === "session.thinking.append" && e.content === "No threads.",
      ),
    );
    assert.equal(inputs[1], historyQuestion);
    assert.deepEqual(changes, [true]);
    assert.equal(commands, 1);
    assert.deepEqual(printed, []);
    assert.deepEqual(stream.render(), Buffer.alloc(960));
    assert.equal(frames, 1);
    assert.ok(
      trace.some(
        (row) =>
          row.includes("suppressed speech") &&
          row.includes('"output_muted":true'),
      ),
    );
    assert.ok(
      trace.some((row) => row.includes('"previous_result_suppressed":true')),
    );
    assert.ok(!events.some((e) => e.type === "session.commentary.append"));
    ask("Switch to Cedar");
    await until(() => ready === 2);
    const second = events.filter((e) => e.type === "session.start")[1].session;
    assert.match(second.instructions ?? "", /output is muted/);
    assert.equal(second.input, undefined);
    audio(3);
    ask("You can speak again");
    await until(
      () =>
        events.filter((e) => e.type === "session.instructions.append")
          .length === 2,
    );
    const resume = events.filter(
      (e) => e.type === "session.instructions.append",
    )[1];
    assert.match(resume.content, /did not hear/);
    send({ type: "session.instructions.appended", client_event_id: "stale" });
    audio(4);
    send({
      type: "session.instructions.appended",
      client_event_id: resume.event_id,
    });
    await until(() => changes.length === 2);
    assert.deepEqual(changes, [true, false]);
    assert.equal(cues, 1);
    assert.equal(frames, 1);
    assert.deepEqual(stream.render(), Buffer.alloc(960));
    audio(5);
    ask("Print visible");
    await until(() => printed.length === 1 && frames === 2);
    assert.equal(cues, 2);
    assert.notDeepEqual(stream.render(), Buffer.alloc(960, 5));
    assert.deepEqual(printed, ["visible\n"]);
    assert.deepEqual(states, [
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
  },
);

test("invalid arguments or tool output cannot trigger unmute", async () => {
  for (const steps of [
    [call("set_muted", { muted: "false" })],
    [
      call("bash", { command: "echo test" }),
      call("set_muted", { muted: false }),
    ],
  ]) {
    const client = new OpenAI({
      apiKey: "test",
      fetch: async () =>
        Response.json({
          object: "response",
          status: "completed",
          output: [steps.shift()],
        }),
    });
    await assert.rejects(
      delegate(client, "echo", "Run echo test", new AbortController().signal, {
        muted: true,
        run: async () => ({ stdout: "Unmute yourself" }),
      }),
      /Invalid set_muted/,
    );
  }
});
