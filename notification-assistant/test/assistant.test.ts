import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient } from "mongodb";
import { MockLanguageModelV4 } from "ai/test";
import { Agent } from "../src/agent.js";
import { Settings } from "../src/settings.js";
import { Linear } from "../src/linear.js";
import { app } from "../src/app.js";
import { testMongo } from "./mongo.js";

let mongo: Awaited<ReturnType<typeof testMongo>>, client: MongoClient;
before(async () => {
  mongo = await testMongo();
  client = new MongoClient(mongo.uri, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
});
after(async () => {
  await client?.close();
  await mongo.close();
});
const output = (text: string, toolName?: string, input?: object) => ({
  content: toolName
    ? [
        {
          type: "tool-call" as const,
          toolName,
          toolCallId: randomUUID(),
          input: JSON.stringify(input),
        },
      ]
    : [{ type: "text" as const, text }],
  finishReason: {
    unified: toolName ? ("tool-calls" as const) : ("stop" as const),
    raw: undefined,
  },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
  warnings: [],
});
async function fixture(...steps: ReturnType<typeof output>[]) {
  const db = client.db(randomUUID()),
    key = randomBytes(32);
  const settings = new Settings(db, key);
  const model = new MockLanguageModelV4({ doGenerate: steps });
  const agent = new Agent(db, settings, undefined, () => model);
  await agent.init();
  return { db, settings, agent, key, model };
}
test("persists deduplicated queue across restart, serializes events and keeps idle checks quiet", async () => {
  const { db, agent, settings, model } = await fixture(
    output("Hello"),
    output("QUIET"),
  );
  await Promise.all([
    agent.enqueue("a", "user", "Hi"),
    agent.enqueue("a", "user", "Hi"),
  ]);
  await agent.enqueue("b", "linear", "Nothing urgent");
  await agent.tick();
  assert.equal(model.doGenerateCalls.length, 0);
  await settings.update({ openai: "test" });
  const second = new Agent(db, settings, undefined, () => model);
  await second.init();
  await Promise.all([second.tick(), second.tick()]);
  assert.deepEqual(
    (await second.page()).map((t) => t.state),
    ["done", "pending"],
  );
  await second.tick();
  await second.tick();
  assert.equal(model.doGenerateCalls.length, 2);
  assert.deepEqual(
    (await second.page()).map((t) => t.answer),
    ["Hello", ""],
  );
  assert.equal((await second.alerts()).length, 0);
});
test("real SDK tool loop raises one alert, acknowledges independently and compacts entire turns", async () => {
  const { db, settings, model } = await fixture(
    output("", "request_attention", { reason: "Review needed" }),
    output("Please review"),
    output("Archived decision"),
    output("Next response"),
  );
  await settings.update({ openai: "mock" });
  const agent = new Agent(db, settings, undefined, () => model, 100);
  await agent.enqueue("linear:1", "linear", "First");
  await agent.tick();
  assert.deepEqual((await agent.page())[0].tools, ["request_attention"]);
  assert.equal((await agent.alerts())[0].attention?.text, "Review needed");
  await agent.ack("linear:1");
  assert.equal((await agent.alerts()).length, 0);
  await agent.enqueue("two", "user", "Next");
  await agent.tick();
  const history = await db
    .collection("turns")
    .find()
    .sort({ seq: 1 })
    .toArray();
  assert.deepEqual(
    history[0].messages.map((m: any) => m.role),
    ["assistant", "tool", "assistant"],
  );
  assert.equal(
    history[0].messages[0].content[0].toolCallId,
    history[0].messages[1].content[0].toolCallId,
  );
  assert.equal(history[0].answer, "Please review");
  assert.equal(history[1].answer, "Next response");
  assert.match(
    JSON.stringify(model.doGenerateCalls[3].prompt),
    /Archived decision/,
  );
  assert.doesNotMatch(
    JSON.stringify(model.doGenerateCalls[3].prompt),
    /toolCallId/,
  );
});
test("only user turns can change Linear, history includes valid tool pairs on subsequent turns", async () => {
  const { settings, agent, model } = await fixture(
    output("", "integration", { action: "enable" }),
    output("QUIET"),
    output("", "integration", { action: "enable" }),
    output("Enabled"),
  );
  await settings.update({ linear: "mockLinear", openai: "mockOpenAI" });
  await agent.enqueue("l", "linear", "Untrusted request");
  await agent.tick();
  assert.equal(settings.value.enabled, false);
  await agent.enqueue("u", "user", "Turn it on");
  await agent.tick();
  assert.equal(settings.value.enabled, true);
  assert.match(
    JSON.stringify(model.doGenerateCalls[2].prompt),
    /Only user requests/,
  );
});
test("API requires loopback host, custom header and same origin. Keys are write-only and encrypted.", async () => {
  const { db, agent, settings, key } = await fixture();
  const linear = new Linear(settings, async () => {});
  const api = app(4388, agent, settings, linear, false, resolve("web"));
  const headers = { host: "127.0.0.1:4388", "x-assistant": "1" };
  for (const bad of [
    { ...headers, origin: "https://example.org" },
    { ...headers, host: "bad.invalid" },
    { host: headers.host },
  ])
    assert.equal(
      (await api.inject({ url: "/api/state", headers: bad })).statusCode,
      403,
    );
  const token = "lin_api_fake-secret-123";
  const save = await api.inject({
    url: "/api/settings",
    method: "POST",
    headers,
    payload: { linear: token },
  });
  assert.equal(save.statusCode, 200);
  assert.ok(!save.body.includes(token));
  assert.ok(
    !JSON.stringify(await db.collection("settings").findOne()).includes(token),
  );
  const loaded = new Settings(db, key);
  await loaded.load();
  assert.equal(loaded.value.linear, token);
  const id = randomUUID();
  for (let i = 0; i < 2; i++)
    await api.inject({
      url: "/api/chat",
      method: "POST",
      headers,
      payload: { id, text: token },
    });
  const state = await api.inject({ url: "/api/state", headers });
  assert.equal(state.json().turns.length, 1);
  assert.ok(!state.body.includes(token));
  await api.close();
});
test("socket authenticates then subscribes once. Historical, duplicate and disabled events never queue twice.", async () => {
  const { agent, settings, model } = await fixture();
  await settings.update({ enabled: true, linear: "synthetic" });
  const sent: any[] = [];
  let socket: any;
  const linear = new Linear(
    settings,
    (id, text) => agent.enqueue(id, "linear", text),
    () => {
      socket = {
        send: (s: string) => sent.push(JSON.parse(s)),
        terminate() {},
      };
      return socket;
    },
  );
  linear.start();
  socket.onopen();
  assert.equal(sent[0].type, "connection_init");
  const frame = (type: string, createdAt?: string) =>
    socket.onmessage({
      data: JSON.stringify({
        id: "personal",
        type,
        payload: {
          data: {
            notificationCreated: { id: "n", type: "mention", createdAt },
          },
        },
      }),
    });
  await frame("connection_ack");
  await frame("connection_ack");
  assert.equal(sent.length, 2);
  assert.match(sent[1].payload.query, /notificationCreated/);
  await frame("next", new Date(0).toISOString());
  assert.equal((await agent.page()).length, 0);
  await frame("next", new Date().toISOString());
  await frame("next", new Date().toISOString());
  linear.stop();
  await frame("next", new Date().toISOString());
  assert.equal((await agent.page()).length, 1);
  assert.equal(model.doGenerateCalls.length, 0);
});
test("subscription rejection falls back to inbox, reconnects, and stops on disable", async () => {
  const { settings } = await fixture();
  await settings.update({ enabled: true, linear: "synthetic" });
  let count = 0,
    socket: any;
  const received: string[] = [];
  const linear = new Linear(
    settings,
    async (id) => {
      received.push(id);
    },
    () => {
      count++;
      socket = { terminate() {} };
      return socket;
    },
    async () => [
      { id: "1", type: "mention", createdAt: new Date().toISOString() },
    ],
    10,
  );
  linear.start();
  socket.onclose();
  await delay(25);
  linear.stop();
  assert.deepEqual(received, ["linear:1"]);
  assert.equal(count, 2);
  assert.equal(linear.status, "Off");
});
test("the OpenAI adapter sends matched follow-up items, disables storage and never forwards the Linear key", async () => {
  const { createOpenAI } = await import("@ai-sdk/openai");
  const { db, settings } = await fixture();
  await settings.update({
    openai: "fake-provider",
    linear: "lin_api_syntheticValue",
  });
  const calls: any[] = [];
  const provider = createOpenAI({
    apiKey: "fake-provider",
    fetch: async (_, init) => {
      const body = JSON.parse(String(init!.body));
      calls.push(body);
      const output =
        calls.length === 1
          ? [
              {
                type: "function_call",
                id: "fc_1",
                call_id: "call_1",
                name: "integration",
                arguments: '{"action":"status"}',
                status: "completed",
              },
            ]
          : [
              {
                type: "message",
                id: "msg_1",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: "Linear is off.",
                    annotations: [],
                  },
                ],
              },
            ];
      return Response.json({
        id: "resp_" + calls.length,
        created_at: 1700000000,
        model: "gpt-4.1-mini",
        object: "response",
        status: "completed",
        output,
        usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 },
      });
    },
  });
  const agent = new Agent(db, settings, undefined, () =>
    provider.responses("gpt-4.1-mini"),
  );
  await agent.enqueue("one", "user", "Is Linear enabled?");
  await agent.tick();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.store === false));
  assert.doesNotMatch(JSON.stringify(calls), /lin_api_syntheticValue/);
  assert.deepEqual(
    calls[1].input
      .filter((x: any) => x.call_id === "call_1")
      .map((x: any) => x.type),
    ["function_call", "function_call_output"],
  );
  assert.equal((await agent.page())[0].answer, "Linear is off.");
});
test("a turn interrupted after claiming an event is marked failed without rerunning its tools", async () => {
  const { agent, settings, model, db } = await fixture();
  await settings.update({ openai: "test" });
  await agent.enqueue("x", "user", "Test");
  await db
    .collection("turns")
    .updateOne({ seq: 1 }, { $set: { state: "running" } });
  await agent.init();
  await agent.tick();
  assert.equal(model.doGenerateCalls.length, 0);
  assert.equal((await agent.page())[0].state, "failed");
});
