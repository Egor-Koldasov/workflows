import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient } from "mongodb";
import { MongoLoopStorage } from "../../core/src/db/mongodb/mongo-storage.ts";
import { OpenaiAdapter } from "../../core/src/providers/OpenaiAdapter.ts";
import { testMongo } from "./mongo.ts";
import { connectDevice } from "../../connector/src/client.ts";
import { Devices } from "../src/devices.ts";
import { Assistant } from "../src/assistant.ts";
import { createApi } from "../src/http.ts";
import { createEvents } from "../src/events.ts";

process.env.ACCESS_TOKEN = "unused-test-key";
const provider = new OpenaiAdapter();
const mongo = await testMongo();
const client = new MongoClient(mongo.uri, {
  serverSelectionTimeoutMS: 8000,
});
const db = client.db("workflows_test_" + randomUUID());
const store = new MongoLoopStorage(db);
const userId = "test-user";
const assistant = new Assistant(store, provider, userId);
const api = createApi(assistant);
const events = createEvents(store, userId, 20);
type Response = Awaited<ReturnType<OpenaiAdapter["executeLlmRequest"]>>;

let connected = false;
before(async () => {
  await client.connect();
  connected = true;
  events.server.listen(0, "127.0.0.1");
  await once(events.server, "listening");
});
beforeEach(async () => {
  await store.threads.deleteMany({});
});
after(async () => {
  events.close();
  await api.close();
  try {
    if (connected) await db.dropDatabase();
  } finally {
    await client.close();
    await mongo.close();
  }
});

function send(text: string, messageId = randomUUID()) {
  return api.inject({
    method: "POST",
    url: "/api/assistant/messages",
    payload: { id: messageId, text },
  });
}

function reply(text: string) {
  return {
    model: "stub",
    output: [
      {
        id: randomUUID(),
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    ],
  } as Response;
}

test("clients cannot choose a user or create another conversation", async () => {
  const empty = await api.inject("/api/assistant");
  assert.deepEqual(empty.json(), {
    entries: [],
    status: "idle",
    revision: 0,
    setup: { model: "gpt-6.3-astra", tools: ["get-time"] },
  });
  assert.equal((await send("   ")).statusCode, 400);
  assert.equal((await api.inject("/api/threads")).statusCode, 404);
  assert.equal(
    (
      await api.inject({
        method: "POST",
        url: `/api/threads/${randomUUID()}/messages`,
        payload: { id: randomUUID(), text: "hello" },
      })
    ).statusCode,
    404,
  );
  for (const extra of [{ userId: "other" }, { threadId: randomUUID() }]) {
    const response = await api.inject({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { id: randomUUID(), text: "hello", ...extra },
    });
    assert.equal(response.statusCode, 400);
  }
  assert.equal(await store.threads.countDocuments(), 0);
});

test("the same user resumes across restarts and other users have independent histories", async () => {
  provider.executeLlmRequest = async () => reply("Hello");
  assert.equal((await send("Hi")).statusCode, 202);
  await assistant.stop();

  const restarted = new Assistant(new MongoLoopStorage(db), provider, userId);
  const second = new Assistant(store, provider, "second");
  assert.deepEqual((await second.read()).entries, []);
  await second.send({ id: randomUUID(), text: "Private" });
  await second.stop();

  let previous: unknown[] = [];
  provider.executeLlmRequest = async (prefix) => {
    previous = prefix.map((item) => item.providerApiData);
    return reply("Still here");
  };
  await restarted.send({ id: randomUUID(), text: "Are you there?" });
  await restarted.stop();
  assert.match(JSON.stringify(previous), /Hello/);
  assert.doesNotMatch(JSON.stringify(previous), /Private/);
  const result = await api.inject("/api/assistant?userId=second");
  assert.deepEqual(
    result.json().entries.map((entry: { text: string }) => entry.text),
    ["Hi", "Hello", "Are you there?", "Still here"],
  );
  assert.deepEqual((await store.threads.distinct("_id")).sort(), [
    "second",
    userId,
  ]);
});

test("two workers serialize a thread and duplicate IDs remain safe to retry", async () => {
  const other = new Assistant(new MongoLoopStorage(db), provider, userId);
  const first = randomUUID();
  let active = 0;
  let peak = 0;
  provider.executeLlmRequest = async () => {
    peak = Math.max(peak, ++active);
    await delay(50);
    active--;
    return reply("done");
  };
  await assistant.send({ id: first, text: "one" });
  await Promise.all([
    other.send({ id: first, text: "one" }),
    other.send({ id: randomUUID(), text: "two" }),
  ]);
  await Promise.all([assistant.stop(), other.stop()]);
  await send("one", first);
  await assistant.stop();
  const row = await other.read();
  assert.equal(peak, 1);
  assert.equal(row.status, "idle");
  assert.deepEqual(
    row.entries.map((e) => (e.role === "tool" ? e.name : e.text)),
    ["one", "done", "two", "done"],
  );
});

test("the real loop executes get-time and both subscribers see the change", async () => {
  const address = events.server.address();
  assert.ok(address && typeof address !== "string");
  const subscribe = async () => {
    const stream = await fetch(`http://127.0.0.1:${address.port}/api/events`, {
      signal: AbortSignal.timeout(4000),
    });
    const reader = stream.body!.getReader();
    const read = async () => {
      const chunk = await reader.read();
      assert.ok(!chunk.done);
      return new TextDecoder().decode(chunk.value);
    };
    assert.match(await read(), /data: null/);
    return async () => {
      while (!/data: [1-9]/.test(await read())) {}
      await reader.cancel();
    };
  };
  const watchers = await Promise.all([subscribe(), subscribe()]);
  let count = 0;
  provider.executeLlmRequest = async (_, input) => {
    if (++count === 1)
      return {
        model: "stub",
        output: [
          {
            type: "function_call",
            id: "fc",
            name: "get-time",
            call_id: "clock",
            arguments: "{}",
          },
        ],
      } as Response;
    assert.equal(input[0].providerApiData.type, "function_call_output");
    return reply("Time passes.");
  };
  await send("Time?");
  await Promise.all(watchers.map((read) => read()));
  await assistant.stop();
  const result = await assistant.read();
  assert.equal(count, 2);
  assert.equal(result.entries[1].role, "tool");
  assert.match(JSON.stringify(result.entries[1]), /GMT/);
  assert.equal(result.entries[2].role, "assistant");
  assert.deepEqual(result.setup, { model: "stub", tools: ["get-time"] });
  assert.equal(result.raw, undefined);
  const technical = await api.inject("/api/assistant?view=technical");
  assert.equal(technical.headers["cache-control"], "no-store");
  const { raw } = technical.json();
  const stored = await store.threads.findOne({ _id: userId });
  assert.ok(stored);
  assert.deepEqual(raw, { items: stored.items, queue: [] });
  assert.deepEqual(
    raw.items.map((item) => (item.providerApiData as { type: string }).type),
    [
      "message",
      "additional_tools",
      "message",
      "function_call",
      "function_call_output",
      "message",
    ],
  );
});

test("technical view includes only the current user's items and queued messages", async () => {
  provider.executeLlmRequest = async () => reply("Done");
  const other = new Assistant(store, provider, "another-user");
  await other.send({ id: randomUUID(), text: "Private" });
  await other.stop();
  await send("First");
  await assistant.stop();
  // Keep the next message queued behind a lease.
  await store.threads.updateOne(
    { _id: userId },
    {
      $set: {
        lease: {
          token: "private-lease",
          expiresAt: new Date(Date.now() + 60000),
        },
      },
    },
  );
  await send("Waiting");
  await assistant.stop();
  const technical = await api.inject(
    "/api/assistant?view=technical&userId=another-user",
  );
  const body = technical.json();
  assert.equal(body.raw.queue.length, 1);
  assert.equal(body.raw.queue[0].data.message.content[0].text, "Waiting");
  assert.doesNotMatch(technical.body, /Private|private-lease/);
  assert.equal((await api.inject("/api/assistant")).json().raw, undefined);
});

test("records provider failure and recovers an abandoned lease without repeating the request", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  provider.executeLlmRequest = async () => {
    throw new Error("simulated failure");
  };
  await send("fail");
  await assistant.stop();
  assert.equal((await assistant.read()).status, "failed");
  assert.equal(errors.mock.callCount(), 1);
  await store.threads.updateOne(
    { _id: userId },
    { $set: { lease: { token: "lost", expiresAt: new Date(0) } } },
  );
  const row = await store.threads.findOne({ _id: userId });
  assert.ok(row);
  const legacyId = randomUUID();
  await store.threads.insertOne({ ...row, _id: legacyId });
  await assistant.recover();
  await assistant.stop();
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(
    (await store.threads.findOne({ _id: legacyId }))?.lease?.token,
    "lost",
  );
  assert.equal((await assistant.read()).status, "failed");
  provider.executeLlmRequest = async () => reply("back");
  await send("again");
  await assistant.stop();
  assert.equal((await assistant.read()).status, "idle");
});

test("an existing thread gains device tools and screenshots reach only the next model request", async (t) => {
  provider.executeLlmRequest = async () => reply("Hello");
  await send("Hi");
  await assistant.stop();

  const token = randomUUID();
  const devices = new Devices(token);
  const enabled = new Assistant(store, provider, userId, devices);
  const http = createApi(enabled);
  const address = await http.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await http.close();
  });
  const actions: string[] = [];
  const jpeg = "/9j/AA==";
  const view = randomUUID();
  connectDevice(
    address.replace("http:", "ws:") + "/api/connector",
    token,
    {
      id: "office",
      name: "Office Mac",
      platform: "macOS",
      driver: "cua",
      tools: ["computer_use"],
    },
    async (action) => {
      actions.push(action.type);
      return action.type === "inspect_window"
        ? { width: 320, height: 240, jpeg, view, observation: "AXButton" }
        : { ok: true };
    },
  );
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  assert.deepEqual((await http.inject("/api/devices")).json(), {
    enabled: true,
    devices: devices.list(),
  });
  const requests: string[] = [];
  provider.executeLlmRequest = async (prefix, input) => {
    requests.push(JSON.stringify([...prefix, ...input]));
    const call = (name: string, params: unknown) =>
      ({
        model: "stub",
        output: [
          {
            type: "function_call",
            id: randomUUID(),
            name,
            call_id: randomUUID(),
            arguments: JSON.stringify(params),
          },
        ],
      }) as Response;
    switch (requests.length) {
      case 1:
        return call("list_devices", {});
      case 2:
        return call("computer_use", {
          deviceId: "office",
          action: {
            type: "inspect_window",
            pid: 100,
            window_id: 42,
            query: "",
          },
        });
      case 3:
        return call("computer_use", {
          deviceId: "office",
          action: { type: "click", view, x: 10, y: 20, button: "left" },
        });
      default:
        return reply("Done");
    }
  };
  await enabled.send({ id: randomUUID(), text: "Click on my Office Mac" });
  await enabled.stop();
  assert.deepEqual(actions, ["inspect_window", "click"]);
  assert.equal(requests.length, 4);
  assert.match(requests[0], /computer_use/);
  assert.match(requests[1], /Office Mac/);
  assert.ok(requests[2].includes("data:image/jpeg;base64," + jpeg));
  assert.match(requests[2], /input_image/);
  assert.ok(!requests[3].includes(jpeg));
  await enabled.send({ id: randomUUID(), text: "Thanks" });
  await enabled.stop();
  const thread = await enabled.read(true);
  assert.equal(thread.status, "idle");
  assert.ok(!JSON.stringify(thread).includes(jpeg));
  assert.deepEqual(thread.setup.tools, [
    "get-time",
    "list_devices",
    "computer_use",
  ]);
  assert.equal(
    thread.raw!.items.filter(
      (item) =>
        (item.providerApiData as { type: string }).type === "additional_tools",
    ).length,
    1,
  );
});

test("a worker restart never replays an interrupted computer action", async (t) => {
  const devices = new Devices(randomUUID());
  const dispatch = t.mock.method(devices, "computerUse");
  const enabled = new Assistant(store, provider, userId, devices);
  provider.executeLlmRequest = async () => reply("Ready");
  await enabled.send({ id: randomUUID(), text: "Hi" });
  await enabled.stop();
  const [interrupted] = provider.storageAdapter.getApiItemsFromResponse({
    model: "stub",
    output: [
      {
        id: randomUUID(),
        type: "function_call",
        call_id: randomUUID(),
        name: "computer_use",
        arguments: JSON.stringify({
          deviceId: "mac",
          action: {
            type: "key",
            view: randomUUID(),
            key: "enter",
            modifiers: [],
          },
        }),
      },
    ],
  } as Response);
  await store.threads.updateOne(
    { _id: userId },
    { $push: { items: interrupted } },
  );
  await enabled.send({ id: randomUUID(), text: "Did that work?" });
  await enabled.stop();
  assert.equal(dispatch.mock.callCount(), 0);
  assert.match(
    JSON.stringify((await enabled.read()).entries),
    /Interrupted action/,
  );
});
