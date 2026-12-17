import assert from "node:assert/strict";
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { listenInspector } from "../src/inspector.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "voice-inspector-"));
  const directory = join(root, "traces");
  const server = await listenInspector(0, directory);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  assert.equal(addr.address, "127.0.0.1");
  const origin = "http://127.0.0.1:" + addr.port;
  const get = (cursor = "") =>
    fetch(origin + "/trace", {
      headers: { "x-voice-inspector": "1", "x-trace-cursor": cursor },
    });
  return { directory, root, get, origin, port: addr.port };
}

test("inspector automatically tails regular daily files, including replacement and rollover", async (t) => {
  const { directory, origin, get, port } = await fixture(t);
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(
    page.headers.get("content-security-policy")!,
    /script-src 'sha256-/,
  );
  assert.match(await page.text(), /Voice Inspector/);
  assert.equal((await get()).status, 204);
  await mkdir(directory);
  await writeFile(join(directory, "random.jsonl"), "ignore");
  const path = join(directory, "2026-12-17.jsonl");
  await writeFile(path, "one\n");
  await writeFile(join(directory, "2026-12-16.jsonl"), "older\n");
  const first = await get();
  assert.equal(first.headers.get("x-trace-name"), "2026-12-17.jsonl");
  assert.equal(await first.text(), "one\n");
  assert.equal(first.headers.get("access-control-allow-origin"), null);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const cursor = first.headers.get("x-trace-cursor")!;
  assert.equal((await get(cursor)).status, 204);
  await appendFile(path, "two 🌍\n");
  const next = await get(cursor);
  assert.equal(next.headers.get("x-trace-start"), "4");
  assert.equal(await next.text(), "two 🌍\n");
  await rename(path, path + ".old");
  await writeFile(path, "replacement\n");
  assert.equal(
    await (await get(next.headers.get("x-trace-cursor")!)).text(),
    "replacement\n",
  );
  await writeFile(join(directory, "2026-12-18.jsonl"), "tomorrow\n");
  const newDay = await get(cursor);
  assert.equal(newDay.headers.get("x-trace-start"), "0");
  assert.equal(await newDay.text(), "tomorrow\n");
  await assert.rejects(listenInspector(port, directory), {
    code: "EADDRINUSE",
  });
});

test("inspector rejects unexpected authorities, origins, methods, paths, links and cross-site reads", async (t) => {
  const { root, directory, get, origin, port } = await fixture(t);
  await mkdir(directory);
  const outside = join(root, "outside");
  await writeFile(outside, "private content");
  await symlink(outside, join(directory, "2026-12-17.jsonl"));
  await link(outside, join(directory, "2026-12-18.jsonl"));
  assert.equal((await get()).status, 204);
  await rename(directory, directory + ".saved");
  await symlink(root, directory);
  assert.equal((await get()).status, 503);
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/trace",
        headers: { Host: "foreign.invalid:" + port, "x-voice-inspector": "1" },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    )
      .on("error", reject)
      .end();
  });
  assert.equal(badHost, 403);
  assert.equal((await fetch(origin + "/trace")).status, 403);
  const headers = { "x-voice-inspector": "1" };
  for (const originHeader of [
    "null",
    "https://example.invalid",
    "http://localhost:" + port,
  ]) {
    const denied = await fetch(origin + "/trace", {
      headers: { ...headers, origin: originHeader },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
  }
  assert.equal(
    (
      await fetch(origin + "/trace", {
        headers: { ...headers, "sec-fetch-site": "cross-site" },
      })
    ).status,
    403,
  );
  for (const method of ["POST", "OPTIONS", "PUT", "DELETE"])
    assert.equal(
      (await fetch(origin + "/trace", { headers, method })).status,
      405,
    );
  for (const path of [
    "/.env",
    "/traces/2026-12-17.jsonl",
    "/trace?file=../outside",
    "/trace/%2e%2e%2Foutside",
  ])
    assert.equal((await fetch(origin + path, { headers })).status, 404);
});
