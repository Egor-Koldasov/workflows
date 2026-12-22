import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import WebSocket, { WebSocketServer } from "ws";
import { connectDevice } from "../../connector/src/client.ts";
import { type Device } from "../../connector/src/protocol.ts";
import { Devices } from "../src/devices.ts";

function mac(id: string): Device {
  return {
    id,
    name: "Mac",
    platform: "macOS",
    driver: "cua",
    catalog: {
      tools: [{ name: "get_window_state", inputSchema: { type: "object" } }],
    },
  };
}
const screenshot = {
  name: "get_window_state",
  arguments: {
    pid: 100,
    window_id: 42,
    query: "",
  },
} as const;

async function setup(t: TestContext, timeout = 2000, targetId?: string) {
  const token = randomUUID();
  const devices = new Devices(token, timeout, targetId);
  const api = Fastify();
  devices.attach(api);
  const url =
    (await api.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:") +
    "/api/connector";
  t.after(async () => {
    await api.close();
  });
  return { devices, url, token };
}

test("only authenticated connectors can register. Remote connections require TLS", async (t) => {
  const { devices, url, token } = await setup(t);
  assert.throws(
    () =>
      connectDevice("ws://example.org", token, mac("a"), async () => ({
        content: [],
      })),
    /wss/,
  );
  const bad = connectDevice(url, "wrong", mac("a"), async () => ({
    content: [],
  }));
  const [error] = await once(bad, "error");
  assert.match(error.message, /401/);
  assert.deepEqual(devices.list(), []);
});

test("two Macs with the same name are independent. Duplicate IDs cannot take over", async (t) => {
  const { devices, url, token } = await setup(t);
  const seen: string[] = [];
  const add = (id: string) =>
    connectDevice(url, token, mac(id), async () => {
      seen.push(id);
      return { content: [] };
    });
  const a = add("a");
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  const first = devices.target()!;
  add("b");
  await t.waitFor(() => assert.equal(devices.list().length, 2));
  assert.equal(devices.target(), undefined);
  const duplicate = add("a");
  assert.equal((await once(duplicate, "close"))[0], 1008);
  a.close();
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  assert.deepEqual(await devices.target()!.call(screenshot), { content: [] });
  add("a");
  await t.waitFor(() => assert.equal(devices.list().length, 2));
  assert.match(JSON.stringify(await first.call(screenshot)), /session ended/);
  assert.deepEqual(seen, ["b"]);
});

test("pinning an ID never falls back to a different Mac", async (t) => {
  const { devices, token, url } = await setup(t, 2000, "right");
  connectDevice(url, token, mac("left"), async () => ({ error: "wrong" }));
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  assert.equal(devices.target(), undefined);
  connectDevice(url, token, mac("right"), async () => ({ content: [] }));
  await t.waitFor(() => assert.ok(devices.target()));
  assert.deepEqual(await devices.target()!.call(screenshot), { content: [] });
});

test("mismatched replies cannot resolve a call. Disconnect releases it without retry", async (t) => {
  const { devices, url, token } = await setup(t);
  const ws = new WebSocket(url, {
    headers: { Authorization: "Bearer " + token },
  });
  await once(ws, "open");
  ws.send(JSON.stringify(mac("mac")));
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  const pending = devices.target()!.call(screenshot);
  await once(ws, "message");
  ws.send(JSON.stringify({ id: randomUUID(), outcome: { content: [] } }));
  await delay(20);
  assert.match(
    JSON.stringify(await devices.target()!.call(screenshot)),
    /busy/,
  );
  ws.close();
  assert.match(JSON.stringify(await pending), /disconnected/);
});

test("a stalled device is evicted when a call times out", async (t) => {
  const { devices, url, token } = await setup(t, 50);
  connectDevice(url, token, mac("mac"), () => new Promise(() => {}));
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  assert.match(
    JSON.stringify(await devices.target()!.call(screenshot)),
    /timed out/,
  );
  await t.waitFor(() => assert.equal(devices.list().length, 0));
});

test("the connector rejects unrecognized actions before executing them", async (t) => {
  const api = Fastify();
  const server = new WebSocketServer({ server: api.server });
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    server.close();
    await api.close();
  });
  server.on("connection", (socket) =>
    socket.send(
      JSON.stringify({
        id: randomUUID(),
        invocation: { name: "unknown", arguments: {} },
      }),
    ),
  );
  let called = false;
  const ws = connectDevice(
    address.replace("http:", "ws:"),
    randomUUID(),
    mac("a"),
    async () => {
      called = true;
      return { content: [] };
    },
  );
  assert.equal((await once(ws, "close"))[0], 1008);
  assert.equal(called, false);
});

test("cancel aborts only the active device action and never resends after reconnect", async (t) => {
  const { devices, url, token } = await setup(t);
  const controller = new AbortController();
  let calls = 0,
    aborted = false;
  connectDevice(url, token, mac("worker"), async (_, signal) => {
    calls++;
    await once(signal, "abort");
    aborted = true;
    return { content: [] };
  });
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  const pending = devices.target()!.call(screenshot, controller.signal);
  await t.waitFor(() => assert.equal(calls, 1));
  controller.abort();
  assert.match(JSON.stringify(await pending), /unknown/);
  await t.waitFor(() => assert.ok(aborted && devices.list().length === 0));
  connectDevice(url, token, mac("worker"), async () => {
    calls++;
    return { content: [] };
  });
  await t.waitFor(() => assert.equal(devices.list().length, 1));
  assert.equal(calls, 1);
  assert.deepEqual(await devices.target()!.call(screenshot), {
    content: [],
  });
  assert.equal(calls, 2);
});
