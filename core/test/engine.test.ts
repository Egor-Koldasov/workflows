import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  mkdtempSync,
  cpSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Toolbox,
  registeredTools,
  user,
  system,
  namespace,
  type Device,
} from "../src/tools.ts";
import { discover } from "../src/skills.ts";
import { openai, streamEvents, type Prompt, type Call } from "../src/model.ts";
import { pendingCalls, settings, compact } from "../src/context.ts";
import { clean } from "../src/telemetry.ts";

function root(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-tests-"));
  cpSync(new URL("../skills", import.meta.url), join(dir, "skills"), {
    recursive: true,
  });
  writeFileSync(join(dir, "disabled-tools.json"), "[]");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const device = (id: string): Device => ({
  id,
  name: id,
  online: () => true,
  tools: [
    {
      name: "click",
      inputSchema: { type: "object", properties: { x: { type: "number" } } },
      description: "fixture",
    },
  ],
  call: async () => ({ type: "text", value: id }),
});
const call = (name: string, ns?: string): Call => ({
  type: "tool-call",
  toolCallId: "test",
  toolName: name,
  input: '{"x": 1}',
  ...(ns && { providerOptions: { openai: { namespace: ns } } }),
});
const signal = AbortSignal.timeout(30000);
const sse = (events: unknown[]) =>
  new Response(
    [
      ...events,
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          usage: { input_tokens: 80, output_tokens: 2, total_tokens: 82 },
        },
      },
    ]
      .map((e) => "data: " + JSON.stringify(e) + "\n\n")
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
const textEvent = {
  type: "response.output_text.delta",
  item_id: "msg_1",
  output_index: 0,
  content_index: 0,
  delta: "done",
};
test("real SDK wire prefix includes immutable namespaces when devices change, disappear or are disabled", async (t) => {
  const path = root(t),
    a = device("A"),
    b = device("B");
  const frames: any[] = [];
  const generate = openai(
    () => "stub",
    async (_, options) => {
      frames.push(JSON.parse(String(options?.body)));
      return sse([textEvent]);
    },
  );
  let prompt: Prompt = [system("original prompt")];
  async function send(devices: Device[]) {
    const box = new Toolbox(path, devices);
    prompt = JSON.parse(
      JSON.stringify([...prompt, ...box.updates(prompt), user("continue")]),
    );
    const answer = await generate({
      prompt,
      tools: registeredTools(prompt),
      purpose: "answer",
      signal,
    });
    assert.equal(answer.text, "done");
    prompt.push({
      role: "assistant",
      content: [{ type: "text", text: answer.text }],
    });
  }
  await send([a, b]);
  const first = frames[0];
  assert.equal(first.store, false);
  const defs = first.input.find(
    (i: any) => i.type === "additional_tools",
  ).tools;
  assert.equal(defs.filter((d: any) => d.type === "namespace").length, 2);
  assert.equal(defs.at(-1).tools[0].name, "click");
  assert.deepEqual(defs.at(-1).tools[0].parameters, b.tools[0].inputSchema);
  const ns = namespace(a).name;
  prompt.push(
    { role: "assistant", content: [call("click", ns)] },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "click",
          toolCallId: "test",
          output: {
            type: "content",
            value: [
              { type: "text", text: "Z".repeat(9000) + "tail" },
              {
                type: "file",
                mediaType: "image/png",
                data: { type: "data", data: "AQID" },
              },
            ],
          },
        },
      ],
    },
  );
  await send([a, b]);
  await send([]);
  writeFileSync(join(path, "disabled-tools.json"), '["click"]');
  await send([b]);
  writeFileSync(join(path, "disabled-tools.json"), "[]");
  await send([a, b]);
  await send([
    {
      ...a,
      instructions: "changed",
      tools: [{ ...a.tools[0], description: "revision" }],
    },
  ]);
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1],
      curr = frames[i];
    assert.equal(
      JSON.stringify(curr.input.slice(0, prev.input.length)),
      JSON.stringify(prev.input),
    );
    assert.deepEqual(curr.tools, prev.tools);
  }
  const last = frames.at(-1).input;
  assert.equal(
    last.filter((i: any) => i.type === "additional_tools").length,
    2,
  );
  assert.equal(last.find((i: any) => i.type === "function_call").namespace, ns);
  assert.equal(
    last.find((i: any) => i.type === "function_call").arguments,
    '{"x": 1}',
  );
  assert.match(JSON.stringify(last), /Z{9000}tail/);
  assert.match(JSON.stringify(last), /data:image\/png;base64,AQID/);
});
test("SDK returns a namespaced native call and verifies availability at execution", async (t) => {
  const path = root(t),
    a = device("A"),
    b = device("B"),
    ns = namespace(b).name;
  const box = new Toolbox(path, [a, b]);
  const item = {
    id: "fc_1",
    type: "function_call",
    call_id: "test",
    name: "click",
    namespace: ns,
    arguments: '{"x":1}',
    status: "completed",
  };
  const generate = openai(
    () => "stub",
    async () =>
      sse([
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, arguments: "", status: "in_progress" },
        },
        { type: "response.output_item.done", output_index: 0, item },
      ]),
  );
  const prompt = [...box.updates([]), user("click")];
  const { calls } = await generate({
    prompt,
    tools: registeredTools(prompt),
    purpose: "answer",
    signal,
  });
  assert.equal(calls[0].providerOptions?.openai?.namespace, ns);
  assert.deepEqual(await box.execute(calls[0], signal), {
    type: "text",
    value: "B",
  });
  assert.equal((await box.execute(call("click"), signal)).type, "error-text");
  writeFileSync(join(path, "disabled-tools.json"), '["click"]');
  assert.equal((await box.execute(calls[0], signal)).type, "error-text");
});
test("prompt revision contains full new instructions and diff, skills disclose only metadata until loaded", async (t) => {
  const path = root(t),
    box = new Toolbox(path, []);
  const old = {
    kind: "config" as const,
    id: "r",
    turn: "turn",
    messages: [system("one\ntwo")],
    prompt: "one\ntwo",
  };
  const next = settings([old], "one\nthree", box);
  const text = JSON.stringify(next);
  assert.match(text, /-two\\n\+three/);
  assert.match(text, /one\\nthree/);
  assert.match(text, /diagnose/);
  assert.doesNotMatch(text, /Gather the exact/);
  assert.match(
    JSON.stringify(
      await box.execute(
        { ...call("load_skill"), input: { name: "diagnose" } },
        signal,
      ),
    ),
    /Gather the exact/,
  );
  assert.equal(
    (
      await box.execute(
        { ...call("load_skill"), input: { name: "../prompt.md" } },
        signal,
      )
    ).type,
    "error-text",
  );
  symlinkSync(path, join(path, "skills", "bad"));
  assert.equal(discover(join(path, "skills")).has("bad"), false);
  const open = {
    ...old,
    messages: [{ role: "assistant" as const, content: [call("click")] }],
  };
  assert.equal(pendingCalls(open.messages).length, 1);
  await assert.rejects(
    compact(
      [open],
      "new",
      box,
      async () => {
        throw Error("unexpected");
      },
      signal,
      2000,
    ),
    /closed tool calls/,
  );
});
test("redacts embedded credentials while preserving useful text", () => {
  const secret = "NeverLogFixtureValue";
  const value = clean({
    cookie: secret,
    authorization: secret,
    user: "hello",
    count: 42,
    inner: JSON.stringify({ password: secret }),
    url: "https://example.org/?signature=" + secret,
    text: "api_key=" + secret + " hello",
    db: "mongodb://u:" + secret + "@host/db",
  });
  assert.ok(!JSON.stringify(value).includes(secret));
  assert.equal(value.count, 42);
  assert.equal(value.user, "hello");
});
test("redacts incomplete SSE, split credentials, nested headers and opaque provider state", () => {
  const hidden = "NeverLogFixtureValue";
  const chunks = ["Bearer ", hidden].map(
    (delta) => "data: " + JSON.stringify({ ...textEvent, delta }),
  );
  const visible = streamEvents(
    [...chunks, 'data: {"delta":"' + hidden, "data: [DONE]"].join("\n"),
  );
  assert.doesNotMatch(JSON.stringify(visible), new RegExp(hidden));
  assert.equal(visible.at(-1), "[DONE]");
  const fields = {
    headers: { "Set-Cookie": [hidden], Authorization: "Basic " + hidden },
    password: 123456,
    opaque: JSON.stringify({ encrypted_content: hidden }),
    normal: "Basic arithmetic",
  };
  assert.doesNotMatch(
    JSON.stringify(clean(fields, true)),
    new RegExp(hidden + "|123456"),
  );
  assert.equal(clean(fields).normal, fields.normal);
  assert.equal(clean("Basic introduction"), "Basic introduction");
  assert.equal(
    clean("Basic " + Buffer.from("u:p").toString("base64")),
    "[REDACTED]",
  );
  assert.equal(clean(fields).opaque, fields.opaque);
});
test("a large pair goes to bounded summary batches as data through its last byte", async (t) => {
  const path = root(t),
    box = new Toolbox(path, []);
  const messages: Prompt = [
    { role: "assistant", content: [call("click")] },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "test",
          toolName: "click",
          output: { type: "text", value: "🚀".repeat(4500) + "TAIL-MARKER" },
        },
      ],
    },
  ];
  const batches: string[] = [];
  const checkpoint = await compact(
    [{ kind: "result", id: "fixture", turn: "fixture", messages }],
    "Latest full instructions",
    box,
    async ({ prompt, purpose, tools }) => {
      assert.equal(purpose, "summary");
      assert.equal(tools.length, 0);
      assert.equal(
        prompt.some((m) => m.role === "tool" || m.role === "assistant"),
        false,
      );
      batches.push(JSON.stringify(prompt));
      return {
        text: "ongoing task",
        calls: [],
        parts: [],
        finish: "stop",
        usage: {
          inputTokens: {
            total: 500,
            noCache: 500,
            cacheRead: 0,
            cacheWrite: 0,
          },
          outputTokens: { text: 5, total: 5, reasoning: 0 },
        },
      };
    },
    signal,
    2200,
  );
  assert.ok(batches.length > 1);
  assert.match(batches.at(-1)!, /TAIL-MARKER/);
  assert.deepEqual(checkpoint.messages[0], system("Latest full instructions"));
  assert.match(JSON.stringify(checkpoint.messages[1]), /ongoing task/);
});
