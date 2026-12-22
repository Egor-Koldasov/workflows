import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient } from "mongodb";
import { MongoLoopStorage } from "../../core/src/db/mongodb/mongo-storage.ts";
import { OpenaiAdapter } from "../../core/src/providers/OpenaiAdapter.ts";
import { testMongo } from "./mongo.ts";
import { connectDevice } from "../../connector/src/client.ts";
import { Devices } from "../src/devices.ts";
import { History } from "../src/history.ts";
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

test("clients cannot set a user or thread in the message body or create another conversation", async () => {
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

function fakeDevice(
  t: TestContext,
  devices: Devices,
  handler: NonNullable<ReturnType<Devices["target"]>>["call"] = async () => ({
    content: [],
  }),
) {
  const dispatch = t.mock.fn(handler);
  t.mock.method(devices, "target", () => ({
    id: "local",
    catalog: {
      tools: [{ name: "list_windows", inputSchema: { type: "object" } }],
    },
    call: dispatch,
  }));
  return dispatch;
}

test("an existing chat gains device tools and persists exact observations across turns", async (t) => {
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
  const before = "/9j/AA==";
  const after = "/9j/BB==";

  connectDevice(
    address.replace("http:", "ws:") + "/api/connector",
    token,
    {
      id: "office",
      name: "Office Mac",
      platform: "macOS",
      driver: "cua",
      catalog: {
        tools: ["get_window_state", "click"].map((name) => ({
          name,
          inputSchema: { type: "object" },
        })),
      },
    },
    async (action) => {
      actions.push(action.name);
      return action.name === "get_window_state"
        ? {
            content: [
              {
                type: "image",
                mimeType: "image/jpeg",
                data: actions.length === 1 ? before : after,
              },
              { type: "text", text: "AXButton Alpha, AXButton Beta" },
            ],
            structuredContent: {
              pid: 100,
              window_title:
                actions.length === 1 ? "FirstFixture" : "SecondFixture",
            },
          }
        : { content: [{ type: "text", text: "effect: unverifiable" }] };
    },
  );
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  assert.deepEqual((await http.inject("/api/devices")).json(), {
    enabled: true,
    devices: devices.list(),
    targetId: "office",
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
      case 3:
        return call("get_window_state", { pid: 100, window_id: 42, query: "" });
      case 2:
        return call("click", {
          pid: 100,
          window_id: 42,
          x: 10,
          y: 20,
          button: "left",
        });
      default:
        return reply("Done");
    }
  };
  await enabled.send({ id: randomUUID(), text: "Click on my Office Mac" });
  await enabled.stop();
  assert.deepEqual(actions, ["get_window_state", "click", "get_window_state"]);
  assert.equal(requests.length, 4);
  assert.match(requests[0], /get_window_state/);
  assert.ok(requests[1].includes("data:image/jpeg;base64," + before));
  assert.match(requests[1], /input_image/);
  assert.match(requests[1], /structuredContent/);
  assert.match(requests[2], /effect: unverifiable/);
  assert.ok(requests[2].includes(before));
  assert.match(
    requests[3],
    /FirstFixture.*effect: unverifiable.*SecondFixture/,
  );
  assert.ok(requests[3].includes(before));
  assert.ok(requests[3].includes(after));
  await enabled.send({ id: randomUUID(), text: "Thanks" });
  await enabled.stop();
  const thread = await enabled.read(true);
  assert.equal(thread.status, "idle");
  assert.equal(requests.length, 5);
  for (const data of [requests[4], JSON.stringify(thread.raw)]) {
    assert.match(data, /FirstFixture.*effect: unverifiable.*SecondFixture/);
    assert.ok(data.includes(before) && data.includes(after));
  }
  assert.deepEqual(thread.setup.tools, [
    "get-time",
    "get_window_state",
    "click",
  ]);
  assert.equal(
    thread.raw!.items.filter(
      (item) =>
        (item.providerApiData as { type: string }).type === "additional_tools",
    ).length,
    3,
  );
});

test("a worker restart never replays an interrupted computer action", async (t) => {
  const devices = new Devices(randomUUID());
  const dispatch = fakeDevice(t, devices);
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
        name: "list_windows",
        arguments: JSON.stringify({ app: "Fixture" }),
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

test("expired access holds the queue without claiming it or calling a model", async () => {
  let ready = false,
    calls = 0;
  const waiting = new Assistant(
    store,
    provider,
    userId,
    undefined,
    () => ready,
  );
  provider.executeLlmRequest = async () => {
    calls++;
    return reply("ready");
  };
  await waiting.send({ id: randomUUID(), text: "pending" });
  await waiting.recover();
  await waiting.stop();
  const state = await waiting.read();
  assert.equal(state.status, "failed");
  assert.match(state.problem ?? "", /expired/);
  assert.ok(state.entries[0].role === "user" && state.entries[0].queued);
  assert.equal(calls, 0);
  ready = true;
  await waiting.recover();
  await waiting.stop();
  assert.equal(calls, 1);
  assert.equal((await waiting.read()).status, "idle");
});

test("restart closes an unfinished legacy computer call and preserves the queued correction", async (t) => {
  const devices = new Devices(randomUUID());
  const dispatch = fakeDevice(t, devices);
  const worker = new Assistant(store, provider, userId, devices, () => false);
  await worker.send({ id: randomUUID(), text: "correction" });
  const [interrupted] = provider.storageAdapter.getApiItemsFromResponse({
    model: "stub",
    output: [
      {
        id: randomUUID(),
        type: "function_call",
        call_id: "old-call",
        name: "computer_use",
        arguments: JSON.stringify({
          deviceId: "mac",
          action: { type: "click", x: 10, y: 10, button: "left" },
        }),
      },
    ],
  } as Response);
  await store.threads.updateOne(
    { _id: userId },
    {
      $push: { items: interrupted },
      $set: {
        lease: { token: "dead", expiresAt: new Date(0) },
        "execution.lastStarted": Date.now() - 2000,
        "execution.lastEnded": 0,
      },
    },
  );
  const restarted = new Assistant(store, provider, userId, devices);
  const requests: string[] = [];
  provider.executeLlmRequest = async (_, input) => {
    requests.push(JSON.stringify(input));
    return reply("Recovered");
  };
  await restarted.recover();
  await restarted.stop();
  assert.equal(dispatch.mock.callCount(), 0);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /old-call/);
  assert.match(requests[0], /Interrupted action/);
  assert.match(requests[0], /correction/);
  const row = await restarted.read(true);
  assert.equal(row.raw!.queue.length, 0);
  assert.equal(row.status, "idle");
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

test(
  "follow-ups sent during device work are included with the result before the next model call",
  { timeout: 6000 },
  async (t) => {
    const devices = new Devices(randomUUID());
    const worker = new Assistant(store, provider, userId, devices);
    const gate = latch();
    const acting = latch();
    const dispatch = fakeDevice(t, devices, async () => {
      acting.resolve();
      await gate.promise;
      return { content: [{ type: "text", text: "Test window" }] };
    });
    const requests: string[] = [];
    provider.executeLlmRequest = async (_, input) => {
      requests.push(JSON.stringify(input));
      if (requests.length === 1)
        return {
          model: "stub",
          output: [
            {
              id: randomUUID(),
              type: "function_call",
              name: "list_windows",
              call_id: "during",
              arguments: JSON.stringify({ app: "Test" }),
            },
          ],
        } as Response;
      return reply("Corrected");
    };
    await worker.send({ id: randomUUID(), text: "begin" });
    await acting.promise;
    const update = { id: randomUUID(), text: "use the second window" };
    await worker.send(update);
    await worker.send(update);
    assert.equal((await worker.read(true)).raw?.queue.length, 1);
    gate.resolve();
    await worker.stop();
    assert.equal(dispatch.mock.callCount(), 1);
    assert.equal(requests.length, 2);
    assert.match(requests[1], /during/);
    assert.match(requests[1], /use the second window/);
    const state = await worker.read(true);
    assert.equal(state.raw?.queue.length, 0);
    assert.equal(
      state.entries.filter((e) => e.role === "user" && e.text === update.text)
        .length,
      1,
    );
  },
);

test(
  "Stop targets one active run and keeps the next user message",
  { timeout: 6000 },
  async (t) => {
    const devices = new Devices(randomUUID());
    const worker = new Assistant(store, provider, userId, devices);
    const http = createApi(worker);
    t.after(() => http.close());
    const acting = latch();
    const dispatch = fakeDevice(t, devices, async (_action, signal) => {
      acting.resolve();
      await once(signal!, "abort");
      return { error: "Stopped during action, outcome unknown." };
    });
    const requests: string[] = [];
    provider.executeLlmRequest = async (_, input) => {
      requests.push(JSON.stringify(input));
      if (requests.length === 1)
        return {
          model: "stub",
          output: [
            {
              id: randomUUID(),
              type: "function_call",
              name: "list_windows",
              call_id: "stop",
              arguments: JSON.stringify({ app: "Test" }),
            },
          ],
        } as Response;
      return reply("Next task");
    };
    await worker.send({ id: randomUUID(), text: "begin" });
    await acting.promise;
    const { activeId } = await worker.read();
    assert.ok(activeId);
    const stop = (id: string) =>
      http.inject({
        url: "/api/assistant/stop",
        method: "POST",
        payload: { activeId: id },
      });
    assert.equal((await stop(randomUUID())).json().stopped, false);
    await worker.send({ id: randomUUID(), text: "new work" });
    assert.equal((await stop(activeId)).json().stopped, true);
    await worker.stop();
    assert.equal((await stop(activeId)).json().stopped, false);
    assert.equal(dispatch.mock.callCount(), 1);
    assert.equal(requests.length, 2);
    assert.match(requests[1], /new work/);
    assert.equal((await worker.read()).status, "idle");
  },
);

test("model authorization rejection restores the input and waits for a new worker", async () => {
  const denied = new Assistant(store, provider, userId);
  let calls = 0;
  provider.executeLlmRequest = async () => {
    calls++;
    throw Object.assign(new Error("redacted"), { status: 401 });
  };
  const id = randomUUID();
  await denied.send({ id, text: "first" });
  await denied.stop();
  await denied.send({ id, text: "first" });
  await denied.send({ id: randomUUID(), text: "second" });
  await denied.recover();
  await denied.stop();
  assert.equal(calls, 1);
  const state = await denied.read(true);
  assert.equal(state.raw?.queue.length, 2);
  assert.equal(state.status, "failed");
  assert.match(state.problem ?? "", /access was refused/);
  assert.deepEqual(
    state.entries.map((e) => e.role === "user" && e.text),
    ["first", "second"],
  );
  const restarted = new Assistant(store, provider, userId);
  provider.executeLlmRequest = async () => reply("done");
  await restarted.recover();
  await restarted.stop();
  assert.equal((await restarted.read(true)).raw?.queue.length, 0);
});

test(
  "Stop aborts the SDK stream and releases the lease before another turn",
  { timeout: 5000 },
  async (t) => {
    const { turnFetch } = await import("../src/turn.ts");
    const local = new OpenaiAdapter();
    const streaming = latch();
    let aborted = false;
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: unknown, opts: { signal: AbortSignal }) => {
        const stream = new ReadableStream({
          start(controller) {
            opts.signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                controller.error(opts.signal.reason);
              },
              { once: true },
            );
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"type":"response.in_progress"}\n\n',
              ),
            );
            streaming.resolve();
          },
        });
        return new Response(stream, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    );
    local.client = local.client.withOptions({ fetch: turnFetch });
    const worker = new Assistant(store, local, userId);
    await worker.send({ id: randomUUID(), text: "wait" });
    await streaming.promise;
    const { activeId } = await worker.read();
    assert.ok(activeId && worker.cancel(activeId));
    await worker.stop();
    assert.ok(aborted);
    assert.equal((await worker.read()).status, "stopped");
    local.executeLlmRequest = async () => reply("new response");
    await worker.send({ id: randomUUID(), text: "next" });
    await worker.stop();
    assert.equal((await worker.read()).status, "idle");
  },
);

test(
  "Stop during a follow-up append restores it ahead of later input",
  { timeout: 5000 },
  async (t) => {
    const next = randomUUID();
    const appending = latch(),
      release = latch();
    const update = store.threads.updateOne.bind(store.threads);
    t.mock.method(
      store.threads,
      "updateOne",
      async (...args: Parameters<typeof update>) => {
        const result = await update(...args);
        if (
          JSON.stringify(args[1]).includes(next) &&
          JSON.stringify(args[1]).includes("$pull")
        ) {
          appending.resolve();
          await release.promise;
        }
        return result;
      },
    );
    const requests: string[] = [];
    provider.executeLlmRequest = async (_, input) => {
      requests.push(JSON.stringify(input));
      if (requests.length === 1) {
        await assistant.send({ id: next, text: "keep me" });
        return {
          model: "stub",
          output: [
            {
              id: randomUUID(),
              type: "function_call",
              name: "get-time",
              call_id: "clock",
              arguments: "{}",
            },
          ],
        } as Response;
      }
      return reply("ok");
    };
    await assistant.send({ id: randomUUID(), text: "start" });
    await appending.promise;
    const state = await assistant.read();
    assert.ok(state.activeId && assistant.cancel(state.activeId));
    release.resolve();
    await assistant.stop();
    assert.equal(requests.length, 2);
    assert.match(requests[1], /keep me/);
    const final = await assistant.read(true);
    assert.equal(final.raw?.queue.length, 0);
    assert.equal(final.entries.filter((e) => e.id === next).length, 1);
  },
);

const sendFor = (user: string, text: string, id = randomUUID()) =>
  api.inject({
    method: "POST",
    url: "/api/assistant/messages?user=" + user,
    payload: { id, text },
  });
const stopFor = (user: string, activeId: string) =>
  api.inject({
    method: "POST",
    url: "/api/assistant/stop?user=" + user,
    payload: { activeId },
  });
function eventAddress() {
  const address = events.server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port + "/api/events";
}

test("invalid, duplicate or oversized test IDs never access the default conversation", async () => {
  for (const user of [
    "",
    "%20",
    "../alice",
    "a%2Fb",
    "%00",
    "-dash",
    "a".repeat(65),
    "a&user=b",
  ]) {
    assert.equal(
      (await api.inject("/api/assistant?user=" + user)).statusCode,
      400,
    );
    assert.equal((await sendFor(user, "invalid")).statusCode, 400);
    assert.equal((await stopFor(user, randomUUID())).statusCode, 400);
    assert.equal((await fetch(eventAddress() + "?user=" + user)).status, 400);
  }
  assert.equal(
    (await api.inject("/api/assistant?user=" + "A".repeat(64))).statusCode,
    200,
  );
  assert.equal(await store.threads.countDocuments(), 0);
});

test("test URLs preserve default history, isolate technical items and deduplicate per user across restarts", async () => {
  let calls = 0;
  provider.executeLlmRequest = async (prefix, input) => {
    calls++;
    assert.equal(prefix.length, 0);
    return reply(
      JSON.stringify(input).includes("alice-text")
        ? "alice-answer"
        : "other-answer",
    );
  };
  const id = randomUUID();
  await send("default-text", id);
  await sendFor("alice", "alice-text", id);
  await sendFor("alice", "alice-text", id);
  await sendFor("bob", "bob-text", id);
  await assistant.stop();
  assert.equal(calls, 3);
  const restarted = new Assistant(store, provider, userId);
  const fresh = createApi(restarted);
  try {
    const main = await fresh.inject("/api/assistant");
    assert.deepEqual(
      main.json(),
      (await fresh.inject("/api/assistant?user=" + userId)).json(),
    );
    assert.match(main.body, /default-text/);
    const alice = await fresh.inject(
      "/api/assistant?view=technical&user=alice",
    );
    assert.match(alice.body, /alice-text/);
    assert.match(alice.body, /alice-answer/);
    assert.doesNotMatch(alice.body, /bob-text|default-text/);
    const bob = await fresh.inject("/api/assistant?user=bob&view=technical");
    assert.match(bob.body, /bob-text/);
    assert.doesNotMatch(bob.body, /alice-|default-text/);
    assert.equal(
      (await fresh.inject("/api/assistant?user=Alice")).json().entries.length,
      0,
    );
  } finally {
    await fresh.close();
  }
});

test(
  "concurrent users cannot stop each other's turns or see queued corrections",
  { timeout: 6000 },
  async (t) => {
    const a = latch(),
      b = latch(),
      release = latch();
    let corrections = 0;
    provider.executeLlmRequest = async (_, items) => {
      const text = JSON.stringify(items);
      if (text.includes("correction-A")) {
        corrections++;
        return reply("new turn");
      }
      (text.includes("start-A") ? a : b).resolve();
      await release.promise;
      return reply("finished");
    };
    await Promise.all([
      sendFor("alpha", "start-A"),
      sendFor("beta", "start-B"),
    ]);
    await Promise.all([a.promise, b.promise]);
    const read = async (user: string) =>
      (await api.inject("/api/assistant?view=technical&user=" + user)).json();
    const first = await read("alpha"),
      second = await read("beta");
    assert.ok(
      first.activeId && second.activeId && first.activeId !== second.activeId,
    );
    assert.equal((await stopFor("beta", first.activeId)).json().stopped, false);
    await sendFor("alpha", "correction-A");
    assert.equal((await read("alpha")).raw.queue.length, 1);
    assert.equal((await read("beta")).raw.queue.length, 0);
    assert.equal((await stopFor("alpha", first.activeId)).json().stopped, true);
    await t.waitFor(() => assert.equal(corrections, 1));

    assert.equal((await read("beta")).activeId, second.activeId);
    release.resolve();
    await assistant.stop();
    assert.doesNotMatch(
      JSON.stringify(await read("alpha")),
      /finished|start-B/,
    );
    assert.doesNotMatch(
      JSON.stringify(await read("beta")),
      /correction-A|start-A/,
    );
  },
);

test("restart recovers queued test users without claiming unrelated or duplicate work", async () => {
  const offline = new Assistant(
    store,
    provider,
    userId,
    undefined,
    () => false,
  );
  await offline.forUser("test_1").send({ id: randomUUID(), text: "saved" });
  const row = await store.threads.findOne({});
  assert.ok(row);
  await store.threads.updateOne(
    { _id: row._id },
    { $set: { lease: { token: "old", expiresAt: new Date(0) } } },
  );
  await store.threads.insertOne({ ...row, _id: "unrelated" });
  let calls = 0;
  provider.executeLlmRequest = async () => {
    calls++;
    return reply("resumed");
  };
  const fresh = new Assistant(store, provider, userId);
  await Promise.all([fresh.recoverAll(), fresh.recoverAll()]);
  await fresh.stop();
  assert.equal(calls, 1);
  assert.equal((await fresh.forUser("test_1").read()).status, "idle");
  assert.equal(
    (await store.threads.findOne({ _id: "unrelated" }))?.queue.length,
    1,
  );
});

test(
  "event streams only broadcast revisions to subscribers for the same user",
  { timeout: 6000 },
  async (t) => {
    async function watch(user: string) {
      const controller = new AbortController();
      const response = await fetch(eventAddress() + "?user=" + user, {
        signal: controller.signal,
      });
      const reader = response.body!.getReader();
      t.after(() => controller.abort());
      const all: number[] = [];
      const read = async () => {
        try {
          for (;;) {
            const data = await reader.read();
            if (data.done) return;
            for (const match of new TextDecoder()
              .decode(data.value)
              .matchAll(/data: (\d+)/g))
              all.push(Number(match[1]));
          }
        } catch (e) {
          if (!controller.signal.aborted) throw e;
        }
      };
      void read();
      return all;
    }
    const a = await watch("a"),
      a2 = await watch("a"),
      b = await watch("b");
    provider.executeLlmRequest = async () => reply("done");
    await sendFor("a", "first");
    await assistant.stop();
    const revision = (await assistant.forUser("a").read()).revision;
    await t.waitFor(() =>
      assert.ok(a.includes(revision) && a2.includes(revision)),
    );
    assert.equal(b.length, 0);
    const counts = [a.length, a2.length];
    await sendFor("b", "second");
    await assistant.stop();
    await t.waitFor(() => assert.ok(b.includes(revision)));
    assert.deepEqual([a.length, a2.length], counts);
  },
);

test("wire inputs stay append-only through eight observations, restart, disconnect and reconnect", async (t) => {
  const devices = new Devices(randomUUID());
  const local = new OpenaiAdapter();
  const frames: {
    input: Array<{ type: string; output?: unknown; call_id?: string }>;
  }[] = [];
  const tail = "末尾 ✓";
  const long = "長".repeat(8500) + tail;
  const image = Buffer.from("Synthetic image").toString("base64");
  let calls = 0;
  fakeDevice(t, devices, async () => {
    calls++;
    if (calls === 8) return { error: "Synthetic disconnect" };
    return {
      content: [
        { type: "text", text: long + calls },
        { type: "image", mimeType: "image/png", data: image },
      ],
      structuredContent: { step: calls },
      isError: calls === 7,
    };
  });
  local.client = local.client.withOptions({
    maxRetries: 0,
    fetch: async (_, opts) => {
      frames.push(JSON.parse(String(opts?.body)));
      const n = frames.length;
      const response =
        n <= 8
          ? {
              model: "stub",
              output: [
                {
                  type: "function_call",
                  id: "fc_" + n,
                  name: "list_windows",
                  arguments: "{}",
                  call_id: "call" + n,
                },
              ],
            }
          : reply("done");
      return new Response(
        "data: " +
          JSON.stringify({ type: "response.completed", response }) +
          "\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const run = async (connected: boolean) => {
    const worker = new Assistant(
      new MongoLoopStorage(db),
      local,
      userId,
      connected ? devices : undefined,
    );
    await worker.send({ id: randomUUID(), text: "Step " + frames.length });
    await worker.stop();
    assert.equal((await worker.read()).status, "idle");
    return worker;
  };
  await run(true);
  await run(true);
  await run(false);
  const restarted = await run(true);
  assert.equal(calls, 8);
  assert.equal(frames.length, 12);
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1].input,
      next = frames[i].input;
    assert.ok(next.length > prev.length);
    assert.ok(
      JSON.stringify(next.slice(0, prev.length)) === JSON.stringify(prev),
      "prefix changed at request " + (i + 1),
    );
  }
  const last = frames.at(-1)!.input;
  const outputs = last.filter((i) => i.type === "function_call_output");
  assert.equal(outputs.length, 8);
  assert.equal(last.filter((i) => i.type === "additional_tools").length, 2);
  for (let i = 1; i <= 7; i++) {
    assert.equal(outputs[i - 1].call_id, "call" + i);
    assert.deepEqual(outputs[i - 1].output, [
      ...(i === 7
        ? [
            {
              type: "input_text",
              text: "MCP tool returned an error (isError=true).",
            },
          ]
        : []),
      { type: "input_text", text: long + i },
      {
        type: "input_image",
        image_url: "data:image/png;base64," + image,
        detail: "high",
      },
      {
        type: "input_text",
        text: JSON.stringify({ structuredContent: { step: i } }),
      },
    ]);
  }
  assert.equal(
    outputs[7].output,
    JSON.stringify({ error: "Synthetic disconnect" }),
  );
  const app = createApi(restarted);
  t.after(() => app.close());
  const technical = await app.inject("/api/assistant?view=technical");
  const raw = technical
    .json()
    .raw.items.map((i: { providerApiData: unknown }) => i.providerApiData);
  assert.deepEqual(
    raw.filter((d: { type: string }) => d.type === "function_call_output"),
    outputs,
  );
  assert.doesNotMatch(technical.body, /stored_result|Earlier result truncated/);
});

test("a result larger than a MongoDB document survives restart, and missing chunks fail closed", async (t) => {
  const devices = new Devices(randomUUID());
  const image = "A".repeat(17 * 1024 * 1024);
  const dispatch = fakeDevice(t, devices, async () => ({
    content: [{ type: "image", mimeType: "image/png", data: image }],
  }));
  let requests = 0;
  const local = new OpenaiAdapter();
  local.executeLlmRequest = async (prefix, postfix) => {
    if (++requests === 1)
      return {
        model: "stub",
        output: [
          {
            type: "function_call",
            id: "fc_large",
            arguments: "{}",
            call_id: "large",
            name: "list_windows",
          },
        ],
      } as Response;
    const result = [...prefix, ...postfix]
      .map((i) => i.providerApiData)
      .find((d) => d.type === "function_call_output");
    assert.ok(JSON.stringify(result).includes(image));
    return reply("ok");
  };
  const first = new Assistant(store, local, userId, devices);
  await first.send({ id: randomUUID(), text: "first" });
  await first.stop();
  assert.equal((await first.read()).status, "idle");
  const second = new Assistant(
    new MongoLoopStorage(db),
    local,
    userId,
    devices,
  );
  await second.send({ id: randomUUID(), text: "resume" });
  await second.stop();
  assert.equal((await second.read()).status, "idle");
  assert.ok(JSON.stringify((await second.read(true)).raw).includes(image));
  assert.equal(requests, 3);
  const file = await db
    .collection("threadResults.files")
    .findOne({ length: { $gt: 16 * 1024 * 1024 } });
  assert.ok(file);
  await db
    .collection("threadResults.chunks")
    .deleteOne({ files_id: file._id, n: 0 });
  await assert.rejects(second.read(true));
  t.mock.method(console, "error", () => {});
  await second.send({ id: randomUUID(), text: "queued" });
  await second.stop();
  assert.equal(requests, 3);
  assert.equal(dispatch.mock.callCount(), 1);
  const state = await second.read();
  assert.equal(state.status, "failed");
  assert.ok(state.entries.some((e) => e.role === "user" && e.queued));
});

test("context exhaustion is visible and never resets or retries the prefix", async (t) => {
  t.mock.method(console, "error", () => {});
  let requests = 0;
  provider.executeLlmRequest = async () => {
    requests++;
    throw Object.assign(Error("context limit"), {
      status: 400,
      code: "context_length_exceeded",
    });
  };
  await send("keep this");
  await assistant.stop();
  const state = await assistant.read(true);
  assert.match(state.problem ?? "", /context limit/);
  assert.equal(requests, 1);
  assert.match(JSON.stringify(state.raw), /keep this/);
});

test("a reconnect while loading history cannot redirect work to a different Mac", async (t) => {
  const devices = new Devices(randomUUID());
  let connected = "first";
  const dispatched: string[] = [];
  devices.target = () => {
    const id = connected;
    return {
      id,
      catalog: {
        tools: [{ name: "list_windows", inputSchema: { type: "object" } }],
      },
      call: async () => {
        dispatched.push(id);
        return { error: "Session ended" };
      },
    };
  };
  const original = History.prototype.forTurn;
  t.mock.method(
    History.prototype,
    "forTurn",
    async function (this: History, storage: Parameters<History["forTurn"]>[0]) {
      connected = "second";
      return original.call(this, storage);
    },
  );
  const local = new OpenaiAdapter();
  let calls = 0;
  local.executeLlmRequest = async () =>
    ++calls === 1
      ? ({
          model: "stub",
          output: [
            {
              type: "function_call",
              id: randomUUID(),
              name: "list_windows",
              arguments: "{}",
              call_id: "test",
            },
          ],
        } as Response)
      : reply("Stopped");
  const worker = new Assistant(store, local, userId, devices);
  await worker.send({ id: randomUUID(), text: "test" });
  await worker.stop();
  assert.deepEqual(dispatched, ["first"]);
  const state = await worker.read(true);
  assert.match(JSON.stringify(state.raw), /Cua connection: first/);
  assert.doesNotMatch(JSON.stringify(state.raw), /Cua connection: second/);
});
