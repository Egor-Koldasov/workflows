import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { WebSocketServer } from "ws";

test(
  "codex-rpc keeps one initialized connection, progress and pending requests across shells",
  { timeout: 5000 },
  async (t) => {
    const dir = mkdtempSync("/tmp/realtime-rpc-");
    const socketPath = dir + "/socket";
    const http = createServer();
    const ws = new WebSocketServer({ server: http });
    const calls: string[] = [];
    ws.on("connection", (client) => {
      client.on("message", (raw) => {
        const { method, id, result } = JSON.parse(raw.toString());
        const send = (msg: object) => client.send(JSON.stringify(msg));
        if (!method) {
          calls.push(result.decision);
          return;
        }
        calls.push(method);
        if (method === "initialized") return;
        if (method === "thread/list") {
          send({
            method: "turn/started",
            params: { threadId: "T", turn: { id: "U", status: "inProgress" } },
          });
          send({
            method: "item/commandExecution/requestApproval",
            id: 99,
            params: { command: "test" },
          });
        }
        send({ id, result: { data: [] } });
      });
    });
    http.listen(socketPath);
    await once(http, "listening");
    writeFileSync(
      dir + "/codex",
      `#!/bin/sh\necho '${JSON.stringify({ status: "running", socketPath })}'\n`,
      { mode: 0o700 },
    );
    // Only the fixture executable can be discovered by this test process.
    const saved = process.env.PATH;
    process.env.PATH = dir;
    const { bash, closeBash } = await import("../src/bash.ts");
    process.env.PATH = saved;
    t.after(() => {
      closeBash();
      ws.close();
      http.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const run = async (command: string) => {
      const result = await bash(
        JSON.stringify({ command }),
        new AbortController().signal,
      );
      return result.stdout ? JSON.parse(result.stdout) : result;
    };
    assert.deepEqual(await run("codex-rpc thread/list"), { data: [] });
    const { events, pending } = await run("codex-rpc events");
    assert.equal(events[0].turnId, "U");
    assert.equal(JSON.parse(pending[0]).id, 99);
    const reply = `codex-rpc reply '{"id":99,"result":{"decision":"decline"}}'`;
    assert.deepEqual(calls, ["initialize", "initialized", "thread/list"]);
    assert.deepEqual(await run(reply), { sent: 99 });
    assert.deepEqual(await run("codex-rpc events"), {
      pending: [],
      events: [],
    });
    await run("codex-rpc thread/loaded/list");
    assert.deepEqual(calls, [
      "initialize",
      "initialized",
      "thread/list",
      "decline",
      "thread/loaded/list",
    ]);
  },
);
