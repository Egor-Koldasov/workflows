import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import OpenAI from "openai";
import { delegate } from "../src/backend.ts";
import { discoverSkills, localSkills } from "../src/skills.ts";

test("new local skills expose metadata and load by name only", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "voice-skill-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "example");
  await mkdir(dir);
  const path = join(dir, "SKILL.md");
  const header = "---\nname: example\ndescription: Test the catalog\n---\n";
  await writeFile(path, header + "original");
  const skills = discoverSkills(root);
  assert.equal(skills.catalog, "example: Test the catalog");
  await writeFile(path, header + "changed after discovery");
  assert.equal(await skills.load("example"), "changed after discovery");
  assert.equal(await skills.load("../example"), undefined);
  assert.equal(await skills.load("unknown"), undefined);
  await rm(path);
  await writeFile(join(root, "other"), "private");
  await symlink(join(root, "other"), path);
  assert.equal(await skills.load("example"), undefined);
  assert.deepEqual(discoverSkills(root).names, []);
});

const call = (name: string, args: object) => ({
  type: "function_call",
  call_id: name,
  name,
  status: "completed",
  arguments: JSON.stringify(args),
});
const signal = new AbortController().signal;

test("Codex loads its guide only in that tool loop, with traceable calls", async () => {
  const requests: string[] = [];
  const steps = [
    call("load_skill", { name: "codex-app-server" }),
    call("bash", { command: "codex-rpc thread/list '{}'" }),
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "No threads." }],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Four." }],
    },
  ];
  const logs: string[] = [];
  const client = new OpenAI({
    apiKey: "fake",
    fetch: async (_, init) => {
      requests.push(String(init?.body));
      return Response.json({
        object: "response",
        status: "completed",
        output: [steps.shift()],
        usage: { total_tokens: 42 },
      });
    },
  });
  const result = await delegate(client, "echo", "List Codex threads", signal, {
    run: async (args) => {
      assert.equal(JSON.parse(args).command, "codex-rpc thread/list '{}'");
      return { stdout: "[]" };
    },
    trace: (event, fields) => logs.push(JSON.stringify({ event, ...fields })),
  });
  assert.equal(result.content, "No threads.");
  await delegate(client, "echo", "What is two plus two?", signal);
  assert.equal(requests.length, 4);
  assert.match(requests[0], /codex-app-server/);
  assert.doesNotMatch(requests[0], /bidirectional JSON-RPC/);
  assert.match(requests[1], /bidirectional JSON-RPC/);
  assert.doesNotMatch(requests[3], /bidirectional JSON-RPC/);
  assert.match(logs.join(" "), /"loaded":true/);
  assert.match(logs.join(" "), /"stdout":"\[\]"/);
  assert.match(logs.join(" "), /"total_tokens":42/);
  const rows = logs.map((line) => JSON.parse(line));
  const sent = rows.filter((row) => row.event === "backend.request");
  assert.deepEqual(
    sent.map((row) => row.body),
    requests.slice(0, 3).map((line) => JSON.parse(line)),
  );
  assert.deepEqual(
    sent.map((row) => row.step),
    [1, 2, 3],
  );
  const returned = rows.filter((row) => row.event === "backend.response");
  assert.equal(returned[0].output[0].name, "load_skill");
  assert.equal(returned[2].output[0].content[0].text, "No threads.");
});

test("echo_text emits multiline terminal text literally, once, without Bash or a skill", async () => {
  const text = "line one\n$(printf bad); `pwd` $HOME && 'quoted' > /dev/null\n";
  const writes: string[] = [];
  const client = new OpenAI({
    apiKey: "fake",
    fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.store, false);
      assert.ok(
        body.tools.some((tool: { name: string }) => tool.name === "echo_text"),
      );
      return Response.json({
        object: "response",
        status: "completed",
        output: [call("echo_text", { text })],
      });
    },
  });
  const result = await delegate(
    client,
    "echo",
    "Print only in the terminal",
    signal,
    {
      run: async () => assert.fail("shell started"),
      skills: { ...localSkills, load: async () => assert.fail("loaded skill") },
      print: (line) => writes.push(line),
    },
  );
  assert.deepEqual(writes, [text]);
  assert.ok(result.silent);
  assert.ok(!result.content.includes("line one"));
});
