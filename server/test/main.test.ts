import { Authorization } from "../src/auth.ts";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, after, beforeEach, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient, MongoNetworkError } from "mongodb";
import { fileURLToPath } from "node:url";
import { testMongo } from "./mongo.ts";
import { createApi } from "../src/http.ts";
import { connectDevice } from "../../connector/src/client.ts";
import { runBash, bash } from "../../connector/src/bash.ts";
import {
  namespace,
  registeredTools,
  system,
  user,
} from "../../core/src/tools.ts";
import {
  AccessProblem,
  openai,
  type Generate,
  type Generation,
  type Call,
} from "../../core/src/model.ts";
import { context, pendingCalls } from "../../core/src/context.ts";
import { Journal } from "../../core/src/journal.ts";

const root = fileURLToPath(new URL("../../core", import.meta.url));
const local = await testMongo();
const client = new MongoClient(local.uri);
const db = client.db("new_workflows_" + randomUUID());
const owner = "personal:local";
const queue = () => ({ id: randomUUID(), text: "synthetic message" });
const token = randomUUID();
beforeEach(async () => {
  await db.dropDatabase();
});
after(async () => {
  await db.dropDatabase();
  await client.close();
  await local.close();
});
function answer(text: string, calls: Call[] = [], tokens = 80): Generation {
  return {
    text,
    calls,
    parts: [...(text ? [{ type: "text" as const, text }] : []), ...calls],
    finish: calls.length ? "tool-calls" : "stop",
    usage: {
      inputTokens: {
        total: tokens,
        noCache: tokens,
        cacheRead: 0,
        cacheWrite: 0,
      },
      outputTokens: { text: 10, total: 10, reasoning: 0 },
    },
  };
}
function action(name: string, ns?: string, args: unknown = {}): Call {
  return {
    toolName: name,
    type: "tool-call",
    toolCallId: randomUUID(),
    input: JSON.stringify(args),
    ...(ns ? { providerOptions: { openai: { namespace: ns } } } : {}),
  };
}
async function boot(
  t: TestContext,
  generate: Generate,
  budget = 100000,
  ready = () => true,
) {
  const api = await createApi({
    db,
    root,
    owner: "local",
    generate,
    ready,
    connectorToken: token,
    budget,
  });
  t.after(() => api.app.close());
  return api;
}
function latch() {
  let go!: () => void;
  const wait = new Promise<void>((resolve) => (go = resolve));
  return { go, wait };
}
test("main SDK requests preserve the actual serialized prefix across tool steps and fresh workers", async (t) => {
  const wire: any[] = [];
  const sessions: (string | null)[] = [];
  const generate = openai(
    () => "synthetic",
    async (_, options) => {
      const request = JSON.parse(String(options?.body));
      wire.push(request);
      sessions.push(new Headers(options?.headers).get("session-id"));
      const item = {
        type: "function_call",
        id: "fc_" + wire.length,
        name: "get_time",
        call_id: "call_" + wire.length,
        arguments: "{}",
        status: "completed",
      };
      const stream =
        wire.length <= 8
          ? [
              {
                type: "response.output_item.added",
                output_index: 0,
                item: { ...item, arguments: "", status: "in_progress" },
              },
              { type: "response.output_item.done", output_index: 0, item },
            ]
          : [
              {
                type: "response.output_text.delta",
                item_id: "msg_1",
                output_index: 0,
                content_index: 0,
                delta: "complete",
              },
            ];
      return new Response(
        [
          ...stream,
          {
            type: "response.completed",
            response: {
              id: "resp_1",
              status: "completed",
              usage: { input_tokens: 200, output_tokens: 5, total_tokens: 205 },
            },
          },
        ]
          .map((event) => "data: " + JSON.stringify(event) + "\n\n")
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  await db.collection("threads").insertOne({ history: "do not load" });
  for (let n = 0; n < 2; n++) {
    const { app, engine } = await boot(t, generate);
    const payload = queue();
    for (let i = 0; i < 2; i++)
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: "/api/assistant/messages",
            payload,
          })
        ).statusCode,
        202,
      );
    await engine.idle(owner);
    const thread = (await app.inject("/api/assistant?view=technical")).json();
    assert.equal(thread.status, "idle", thread.problem);
    assert.equal(
      thread.entries.filter((e: any) => e.role === "user").length,
      n + 1,
    );
    assert.equal(
      thread.entries.filter((e: any) => e.role === "tool").length,
      8,
    );
    assert.ok(!JSON.stringify(thread).includes("do not load"));
  }
  assert.equal(wire.length, 10);
  assert.ok(sessions[0]);
  assert.equal(new Set(sessions).size, 1);
  assert.ok(
    wire.every(
      (r) => !("prompt_cache_options" in r) && !("prompt_cache_key" in r),
    ),
  );
  for (let i = 1; i < wire.length; i++)
    assert.equal(
      JSON.stringify(wire[i].input.slice(0, wire[i - 1].input.length)),
      JSON.stringify(wire[i - 1].input),
    );
  assert.equal(
    wire.at(-1).input.filter((e: any) => e.type === "function_call_output")
      .length,
    8,
  );
  assert.equal(await db.collection("threads").countDocuments(), 1);
  // A client can choose a test user and message ID, never the cache session.
  const { app, engine } = await boot(t, generate);
  const id = randomUUID();
  for (const name of ["one", "two"]) {
    const response = await app.inject({
      method: "POST",
      url: "/api/assistant/messages?user=" + name,
      headers: { "session-id": id },
      payload: { ...queue(), id },
    });
    assert.equal(response.statusCode, 202);
    await engine.idle("test:" + name);
  }
  assert.equal(sessions.length, 12);
  assert.equal(new Set(sessions).size, 3);
  for (const session of sessions) {
    assert.match(session ?? "", /^[0-9a-f-]{36}$/);
    assert.notEqual(session, id);
  }
});

test("two real connector sockets, deterministic Bash targeting and no device access via URL", async (t) => {
  const dispatched: string[] = [];
  let first = true;
  const { app, engine, peers } = await boot(t, async ({ prompt }) => {
    if (!first) return answer("done");
    first = false;
    return answer("", [
      action("bash", namespace(peers.list().find((d) => d.id === "B")!).name, {
        command: "printf 'fixture only'",
      }),
    ]);
  });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = url.replace("http:", "ws:") + "/api/connector";
  function connect(id: string) {
    const socket = connectDevice(
      addr,
      token,
      {
        id,
        name: "same",
        driver: "cua",
        platform: "macOS",
        catalog: { tools: [bash] },
      },
      (inv, signal) => {
        dispatched.push(id);
        return runBash(inv.arguments, signal);
      },
    );
    t.after(() => socket.terminate());
    return socket;
  }
  const a = connect("A"),
    b = connect("B");
  await t.waitFor(() => assert.equal(peers.list().length, 2));
  const old = peers.list().find((d) => d.id === "A")!;
  const send = (query: string) =>
    app.inject({
      method: "POST",
      url: "/api/assistant/messages" + query,
      payload: queue(),
    });
  assert.equal((await send("")).statusCode, 202);
  await engine.idle(owner);
  assert.deepEqual(dispatched, ["B"]);
  assert.match((await app.inject("/api/assistant")).body, /fixture only/);
  for (const id of ["alice", "local"]) {
    assert.equal((await send("?user=" + id)).statusCode, 202);
    await engine.idle("test:" + id);
    const view = (
      await app.inject("/api/assistant?view=technical&user=" + id)
    ).json();
    assert.ok(!JSON.stringify(view).includes("fixture only"));
    assert.deepEqual(view.setup.tools, ["get_time", "load_skill"]);
    assert.deepEqual(
      (await app.inject("/api/devices?user=" + id)).json().devices,
      [],
    );
  }
  assert.equal((await send("?user=a&user=b")).statusCode, 400);
  assert.equal(
    (
      await app.inject({
        url: "/api/assistant/messages",
        method: "POST",
        headers: { origin: "http://evil.invalid" },
        payload: queue(),
      })
    ).statusCode,
    403,
  );
  a.terminate();
  await t.waitFor(() => assert.equal(peers.list().length, 1));
  connect("A");
  await t.waitFor(() => assert.equal(peers.list().length, 2));
  assert.equal(
    (await old.call("bash", { command: "true" }, AbortSignal.timeout(1000)))
      .type,
    "error-text",
  );
  assert.deepEqual(dispatched, ["B"]);
  b.terminate();
});

test("mid-tool queued follow-ups reach the next step in order once, Stop during input append preserves them", async (t) => {
  const snapshots: string[] = [];
  const { engine } = await boot(t, async ({ prompt }) => {
    snapshots.push(JSON.stringify(prompt));
    return snapshots.length === 1
      ? answer("", [action("get_time")])
      : answer("ok");
  });
  const store = engine.options.store;
  const append = store.append.bind(store);
  let blocked = false;
  t.mock.method(store, "append", async (...args: Parameters<typeof append>) => {
    const record = await append(...args);
    if (record.kind === "assistant" && !blocked) {
      blocked = true;
      const msg = { ...queue(), text: "first steer" };
      await engine.send(owner, msg);
      await engine.send(owner, msg);
      await engine.send(owner, { ...queue(), text: "second steer" });
    } else if (record.kind === "input" && blocked && record.messages.length) {
      engine.stop(owner, args[1]);
    }
    return record;
  });
  await engine.send(owner, queue());
  await engine.idle(owner);
  assert.equal(snapshots.length, 2);
  assert.match(snapshots[1], /tool-result.*first steer.*second steer/);
  assert.equal(snapshots[1].split("first steer").length, 2);
});
test("streaming, stop, user separation and crash recovery never re-dispatch uncertain actions", async (t) => {
  const started = latch();
  let calls = 0;
  const { engine, app } = await boot(t, async ({ signal, delta, prompt }) => {
    if (++calls === 1) {
      delta?.("in progress");
      started.go();
      await delay(5000, null, { signal });
    }
    assert.match(JSON.stringify(prompt), /outcome unknown/i);
    return answer("finished");
  });
  await engine.send(owner, queue());
  await started.wait;
  const state = (await app.inject("/api/assistant")).json();
  assert.match(JSON.stringify(state), /in progress/);
  assert.equal(engine.stop("test:alice", state.activeId), false);
  assert.equal(engine.stop(owner, state.activeId), true);
  await engine.idle(owner);
  assert.equal((await app.inject("/api/assistant")).json().status, "stopped");
  const store = engine.options.store;
  await store.enqueue(owner, queue());
  const lease = await store.claim(owner, "abandoned");
  assert.ok(lease);
  await store.append(owner, "abandoned", {
    kind: "assistant",
    messages: [{ role: "assistant", content: [action("get_time")] }],
  });
  await store.heads.updateOne(
    { _id: owner },
    { $set: { "lease.until": new Date(0) } },
  );
  await engine.recover();
  await engine.idle(owner);
  assert.equal(calls, 2);
  assert.equal((await app.inject("/api/assistant")).json().status, "idle");
});
test("compaction failure keeps the original context, a retry starts prompt then handoff, full history survives", async (t) => {
  let attempt = 0;
  const sessions = new Set<string | undefined>();
  const { engine } = await boot(
    t,
    async ({ purpose, prompt, sessionId }) => {
      sessions.add(sessionId);
      if (purpose === "summary") {
        if (!attempt++) throw Error("summary failure");
        assert.equal(pendingCalls(prompt).length, 0);
        return answer("approved task still pending");
      }
      return answer("original answer", [], 1950);
    },
    2200,
  );
  const state = async () => {
    const db = engine.options.store;
    return db.load((await db.heads.findOne({ _id: owner }))!);
  };
  await engine.send(owner, queue());
  await engine.idle(owner);
  const first = await state();
  await engine.send(owner, queue());
  await engine.idle(owner);
  assert.deepEqual(await state(), first);
  await engine.send(owner, queue());
  await engine.idle(owner);
  const saved = await state();
  assert.deepEqual(saved.slice(0, first.length), first);
  assert.deepEqual([...sessions], [first[0].id]);
  const [cp] = context(saved);
  assert.equal(cp.kind, "checkpoint");
  assert.equal(cp.messages[0].content, cp.prompt);
  assert.match(JSON.stringify(cp.messages[1]), /approved task still pending/);
  assert.equal(saved.flatMap((r) => r.inputs ?? []).length, 3);
});
test("expired authorization holds work; a rejected request restores input without appending it twice", async (t) => {
  let ready = false;
  const { engine } = await boot(
    t,
    async () => {
      ready = false;
      throw new AccessProblem("Unavailable");
    },
    100000,
    () => ready,
  );
  await engine.send(owner, queue());
  await engine.idle(owner);
  const row = async () => engine.options.store.heads.findOne({ _id: owner });
  assert.equal((await row())?.queue.length, 1);
  ready = true;
  await engine.recover();
  await engine.idle(owner);
  assert.ok((await row())?.queue[0].submitted);
  const resumed = await boot(t, async ({ prompt }) => {
    assert.equal(prompt.filter((m) => m.role === "user").length, 1);
    return answer("done");
  });
  await resumed.engine.recover();
  await resumed.engine.idle(owner);
  assert.equal((await row())?.queue.length, 0);
});
test("large answers span documents and a missing chunk fails closed", async () => {
  const store = new Journal(db);
  await store.init();
  await store.enqueue(owner, queue());
  await store.claim(owner, "large");
  const text = "Z".repeat(17 * 1024 * 1024);
  await store.append(owner, "large", {
    kind: "result",
    messages: [user(text)],
  });
  const head = await store.owned(owner, "large");
  assert.ok(JSON.stringify(await store.load(head)).includes(text));
  await store.chunks.deleteOne({ owner, index: 1 });
  await assert.rejects(store.load(head), /Incomplete/);
});
test("Stop during initial admission does not restart the canceled request", async (t) => {
  let calls = 0;
  const { engine } = await boot(t, async () => {
    calls++;
    return answer("unexpected");
  });
  const store = engine.options.store;
  const append = store.append.bind(store);
  t.mock.method(store, "append", async (...args: Parameters<typeof append>) => {
    const saved = await append(...args);
    if (saved.kind === "input") engine.stop(owner, args[1]);
    return saved;
  });
  await engine.send(owner, queue());
  await engine.idle(owner);
  await engine.recover();
  await engine.idle(owner);
  assert.equal(calls, 0);
  assert.equal((await store.heads.findOne({ _id: owner }))?.status, "stopped");
});
test("renewal outage after a tool resumes from its result once, with no duplicated inputs", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "workflows-resume-"));
  t.after(() => rmSync(folder, { force: true, recursive: true }));
  const file = join(folder, ".env");
  const env = {
    CLIENT_ID: "client",
    ACCESS_TOKEN: "initial",
    REFRESH_TOKEN: "synthetic-refresh",
  };
  writeFileSync(
    file,
    Object.entries(env)
      .map(([k, v]) => k + "=" + v)
      .join("\n"),
  );
  let clock = Date.now(),
    grants = 0,
    calls = 0;
  const auth = new Authorization(
    file,
    env,
    async (url, init) => {
      if (String(url).endsWith("/oauth/token"))
        return ++grants === 1
          ? new Response(null, { status: 503 })
          : Response.json({ access_token: "renewed" });
      const req = JSON.parse(String(init?.body));
      const item = {
        type: "function_call",
        id: "fc_1",
        call_id: "call_time",
        arguments: "{}",
        name: "get_time",
        status: "completed",
      };
      if (++calls === 2)
        return Response.json(
          { error: { message: "denied", type: "auth" } },
          { status: 401 },
        );
      if (calls > 2) {
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer renewed",
        );
        assert.equal(req.input.filter((m: any) => m.role === "user").length, 1);
        assert.equal(
          req.input.filter((m: any) => m.type === "function_call_output")
            .length,
          1,
        );
      }
      const parts =
        calls === 1
          ? [
              {
                type: "response.output_item.added",
                output_index: 0,
                item: { ...item, arguments: "", status: "in_progress" },
              },
              { type: "response.output_item.done", output_index: 0, item },
            ]
          : [
              {
                type: "response.output_text.delta",
                item_id: "msg_1",
                output_index: 0,
                content_index: 0,
                delta: "done",
              },
            ];
      return new Response(
        [
          ...parts,
          {
            type: "response.completed",
            response: {
              id: "resp_1",
              status: "completed",
              usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
            },
          },
        ]
          .map((e) => "data: " + JSON.stringify(e) + "\n\n")
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    () => clock,
  );
  const { engine, app } = await createApi({
    db,
    root,
    owner: "local",
    connectorToken: "",
    generate: auth.generate,
    ready: auth.ready,
    prepare: auth.prepare,
    issue: auth.issue,
  });
  t.after(() => app.close());
  const msg = queue();
  await engine.send(owner, msg);
  await engine.idle(owner);
  const store = engine.options.store;
  const head = () => store.heads.findOne({ _id: owner });
  assert.equal((await head())?.queue[0]?.submitted, true);
  assert.match(
    (await app.inject("/api/assistant")).json().problem,
    /retrying/i,
  );
  await engine.refreshAccess();
  await engine.idle(owner);
  assert.equal(calls, 2);
  assert.equal(grants, 1);
  clock += 16000;
  await engine.refreshAccess();
  await engine.idle(owner);
  assert.equal(calls, 3);
  assert.equal((await head())?.queue.length, 0);
  await engine.send(owner, msg);
  await engine.idle(owner);
  const done = (await head())!;
  assert.equal(done.status, "idle");
  assert.equal(done.queue.length, 0);
  const records = await store.load(done);
  assert.equal(records.filter((r) => r.kind === "result").length, 1);
  assert.equal(records.flatMap((r) => r.inputs ?? []).length, 1);
  assert.equal(calls, 3);
  assert.equal(grants, 2);
});
test("permission failure pauses only the affected queue and never replays on scans", async (t) => {
  let calls = 0;
  const { engine } = await boot(t, async () => {
    if (++calls === 1) throw new AccessProblem("Check permissions", true);
    return answer("done");
  });
  await engine.send(owner, queue());
  await engine.idle(owner);
  await engine.recover();
  await engine.idle(owner);
  assert.equal(calls, 1);
  await engine.send("test:alice", queue());
  await engine.idle("test:alice");
  assert.equal(calls, 2);
  await engine.send(owner, queue());
  await engine.idle(owner);
  assert.equal(calls, 3);
});
test("graceful shutdown during pre-dispatch auth keeps one wake without duplicating input", async (t) => {
  const wait = latch();
  const { engine } = await boot(t, async ({ signal }) => {
    wait.go();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    throw new AccessProblem("Authorization interrupted before dispatch.");
  });
  await engine.send(owner, queue());
  await wait.wait;
  await engine.close();
  const head = await engine.options.store.heads.findOne({ _id: owner });
  assert.equal(head?.queue[0]?.submitted, true);
  let calls = 0;
  const resumed = await boot(t, async ({ prompt }) => {
    calls++;
    assert.equal(prompt.filter((m) => m.role === "user").length, 1);
    return answer("resumed");
  });
  await resumed.engine.recover();
  await resumed.engine.idle(owner);
  assert.equal(calls, 1);
});

test("one Mongo claim wins with no lease or an expired lease, and stale owners cannot publish", async () => {
  const store = new Journal(db);
  await store.init();
  const input = queue();
  await store.enqueue(owner, input);
  async function race() {
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () =>
        new Journal(db).claim(owner, randomUUID()),
      ),
    );
    const winners = attempts.filter((h) => h !== null);
    assert.equal(winners.length, 1);
    return winners[0];
  }
  const initial = await race();
  const stale = initial.lease!.turn;
  assert.equal(await store.claim(owner, "early"), null);
  await store.renew(owner, stale);
  await store.heads.updateOne({ _id: owner }, [
    { $set: { "lease.until": "$$NOW" } },
  ]);
  await assert.rejects(store.release(owner, stale, "idle"), /Lease lost/);
  await assert.rejects(store.renew(owner, stale), /Lease lost/);
  const winner = await race();
  assert.equal(winner.revision, initial.revision + 1);
  assert.equal(winner.status, "running");
  await assert.rejects(
    store.append(owner, stale, {
      kind: "input",
      inputs: [input],
      messages: [user(input.text)],
    }),
    /Lease lost/,
  );
  await assert.rejects(
    store.release(owner, stale, "stopped", "stale", [queue()], true),
    /Lease lost/,
  );
  await assert.rejects(store.owned(owner, stale), /Lease lost/);
  assert.equal(await store.interrupt(owner, stale), false);
  assert.deepEqual(await store.owned(owner, winner.lease!.turn), winner);
});

test("startup tracks future leases, follows renewal and marks abandoned empty and paused turns interrupted", async (t) => {
  let calls = 0;
  const { engine } = await boot(t, async () => {
    calls++;
    return answer("ok");
  });
  const store = engine.options.store;
  const queued = "test:pending",
    empty = "test:empty",
    paused = "test:paused";
  for (const key of [queued, empty, paused]) {
    const input = queue();
    await store.enqueue(key, input);
    await store.claim(key, "old");
    if (key === empty)
      await store.append(key, "old", {
        kind: "input",
        inputs: [input],
        messages: [user("previous")],
      });
    await store.heads.updateOne({ _id: key }, [
      {
        $set: {
          "lease.until": { $add: ["$$NOW", 350] },
          paused: key === paused,
        },
      },
    ]);
  }
  await engine.recover();
  await Promise.all([queued, empty, paused].map((key) => engine.idle(key)));
  assert.equal(calls, 0);
  await store.heads.updateOne({ _id: queued }, [
    { $set: { "lease.until": { $add: ["$$NOW", 900] } } },
  ]);
  await t.waitFor(async () =>
    assert.equal((await store.heads.findOne({ _id: empty }))?.status, "failed"),
  );
  assert.equal(calls, 0);
  await t.waitFor(() => assert.equal(calls, 1));
  await engine.idle(queued);
  const abandoned = await store.heads.findOne({ _id: empty });
  assert.match(abandoned!.problem!, /Interrupted/);
  assert.equal(abandoned?.lease, undefined);
  assert.equal((await store.heads.findOne({ _id: queued }))?.queue.length, 0);
  const stopped = await store.heads.findOne({ _id: paused });
  assert.equal(stopped?.paused, true);
  assert.equal(stopped?.queue.length, 1);
  assert.equal(await store.claim(paused, "forbidden"), null);
});

test("a send racing the last empty read wakes once, without polling", async (t) => {
  let calls = 0;
  const { engine } = await boot(t, async () => answer(String(++calls)));
  const store = engine.options.store;
  const work = store.work.bind(store);
  const late = queue();
  let sent = false;
  t.mock.method(store, "work", async (id: string) => {
    const state = await work(id);
    if (!state && !sent) {
      sent = true;
      await engine.send(id, late);
      await engine.send(id, late);
    }
    return state;
  });
  await engine.send(owner, queue());
  await engine.idle(owner);
  assert.equal(calls, 2);
  assert.equal((await store.heads.findOne({ _id: owner }))?.queue.length, 0);
});

test("startup discovery, claim and pre-admission DB failures retry without another send", async (t) => {
  let calls = 0;
  const { engine } = await boot(t, async () => answer(String(++calls)));
  const store = engine.options.store;
  await store.enqueue(owner, queue());
  const fail = () => {
    throw new MongoNetworkError("synthetic outage");
  };
  const discover = store.discover.bind(store);
  let discoveries = 0;
  t.mock.method(store, "discover", () =>
    ++discoveries === 1 ? fail() : discover(),
  );
  t.mock.method(store, "claim", fail, { times: 1 });
  t.mock.method(store, "load", fail, { times: 1 });
  await engine.recover();
  await t.waitFor(() => assert.equal(calls, 1), { timeout: 6000 });
  await engine.idle(owner);
  assert.equal(discoveries, 2);
  const head = await store.heads.findOne({ _id: owner });
  assert.equal(head?.status, "idle");
  assert.equal(head?.queue.length, 0);
});

test("idle auth ticks do no session operations and only wake known blocked queues", async (t) => {
  let ready = false,
    calls = 0;
  const { engine } = await boot(
    t,
    async () => answer(String(++calls)),
    100000,
    () => ready,
  );
  const store = engine.options.store;
  const discovery = t.mock.method(store, "discover");
  const claim = t.mock.method(store, "claim");
  const work = t.mock.method(store, "work");
  const update = t.mock.method(store.heads, "updateMany");
  await engine.recover();
  const ticks = async () => {
    for (let i = 0; i < 10; i++) await engine.refreshAccess();
  };
  await ticks();
  assert.equal(claim.mock.callCount(), 0);
  await engine.send(owner, queue());
  await engine.idle(owner);
  await ticks();
  assert.equal(work.mock.callCount(), 1);
  assert.equal(calls, 0);
  ready = true;
  await engine.refreshAccess();
  await engine.idle(owner);
  assert.equal(calls, 1);
  const previous = [claim.mock.callCount(), work.mock.callCount()];
  await ticks();
  await engine.idle(owner);
  assert.deepEqual([claim.mock.callCount(), work.mock.callCount()], previous);
  assert.equal(discovery.mock.callCount(), 1);
  assert.equal(update.mock.callCount(), 0);
});

test("release retries before or after lost acknowledgement restore only one auth wake", async (t) => {
  let ready = true,
    calls = 0;
  const { engine } = await boot(
    t,
    async ({ prompt }) => {
      if (!calls++) {
        ready = false;
        throw new AccessProblem("temporary outage");
      }
      assert.equal(prompt.filter((m) => m.role === "user").length, 1);
      return answer("resumed");
    },
    100000,
    () => ready,
  );
  const store = engine.options.store;
  const release = store.release.bind(store);
  let attempts = 0;
  t.mock.method(
    store,
    "release",
    async (...args: Parameters<typeof release>) => {
      attempts++;
      if (attempts === 1) throw new MongoNetworkError("before write");
      await release(...args);
      if (attempts === 2) throw new MongoNetworkError("lost acknowledgement");
    },
  );
  await engine.send(owner, queue());
  await engine.idle(owner);
  const head = () => store.heads.findOne({ _id: owner });
  assert.equal((await head())?.queue.length, 1);
  ready = true;
  await t.waitFor(() => assert.equal(calls, 2), { timeout: 3000 });
  await engine.idle(owner);
  assert.equal((await head())?.queue.length, 0);
  assert.equal((await head())?.status, "idle");
});

test("a lost heartbeat during initial load retries the queue without pausing it", async (t) => {
  let calls = 0;
  const { engine } = await boot(t, async () => answer(String(++calls)));
  const store = engine.options.store;
  const load = store.load.bind(store);
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(
    store,
    "renew",
    async () => {
      throw new MongoNetworkError("lost heartbeat");
    },
    { times: 1 },
  );
  t.mock.method(
    store,
    "load",
    async (head: Parameters<typeof load>[0]) => {
      t.mock.timers.tick(12000);
      return load(head);
    },
    { times: 1 },
  );
  await engine.send(owner, queue());
  await engine.idle(owner);
  assert.equal(calls, 0);
  assert.equal((await store.heads.findOne({ _id: owner }))?.paused, false);
  await t.waitFor(() => assert.equal(calls, 1));
  await engine.idle(owner);
  assert.equal((await store.heads.findOne({ _id: owner }))?.queue.length, 0);
});
