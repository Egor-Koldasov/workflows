import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { discover, openCua } from "../../connector/src/cua.ts";
import { type Catalog, type Invocation } from "../../connector/src/protocol.ts";
import { OpenaiAdapter } from "../../core/src/providers/OpenaiAdapter.ts";
import { LlmLoop } from "../../core/src/design/agent.ts";
import { deviceTools } from "../src/deviceTools.ts";
import { Devices } from "../src/devices.ts";

const example: Catalog = {
  instructions: "Driver initialization fixture.",
  tools: ["test_new_tool", "another"].map((name) => ({
    name,
    description: "Keep all of this. " + name,
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string" },
        nested: { anyOf: [{ type: "integer" }, { type: "null" }] },
      },
      additionalProperties: false,
    },
  })),
};
process.env.ACCESS_TOKEN = "synthetic";

test("discover follows every page with its opaque cursor and preserves exact inputs", async () => {
  const calls: unknown[] = [];
  const result = await discover({
    getInstructions: () => example.instructions,
    listTools: async (params) => {
      calls.push(params);
      return params?.cursor
        ? { tools: [example.tools[1]] }
        : { tools: [example.tools[0]], nextCursor: "next /+== " };
    },
  });
  assert.deepEqual(calls, [{}, { cursor: "next /+== " }]);
  assert.deepEqual(result, example);
  await assert.rejects(
    discover({
      getInstructions: () => undefined,
      listTools: async () => ({ tools: [], nextCursor: "same" }),
    }),
    /cursor/,
  );
});

async function assertWire(catalog: Catalog | undefined) {
  const devices = new Devices(randomUUID());
  if (catalog)
    devices.target = () => ({
      id: "test",
      catalog,
      call: async () => {
        throw Error("Unexpected dispatch");
      },
    });
  const p = new OpenaiAdapter();
  let body: {
    input: Array<{
      type: string;
      tools?: unknown[];
      content?: { text: string }[];
    }>;
  };
  p.client = p.client.withOptions({
    maxRetries: 0,
    fetch: async (_url, opts) => {
      body = JSON.parse(String(opts?.body));
      return new Response(
        'data: {"type":"response.completed","response":{"output":[]}}\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const { apiProvider } = deviceTools(devices, p);
  const legacy = [
    "computer_use",
    "list_devices",
    ...(catalog?.tools.map((t) => t.name) ?? []),
  ].map((name) => ({
    name,
    description: "legacy definition",
    parameters: { type: "object" },
  }));
  for (const old of [[], legacy]) {
    const prefix = p.storageAdapter.buildApiItemsFromAssembledInput({
      system: {
        type: LlmLoop.InputPrefixType.Reset,
        systemPrompt: ["Keep this"],
        addedToolDefinitions: [...LlmLoop.baseTools().map(([d]) => d), ...old],
      },
      user: { messages: [] },
    });
    const before = JSON.stringify(prefix);
    await apiProvider.executeLlmRequest(prefix, []);
    assert.equal(JSON.stringify(prefix), before);
    const tools = body!.input.flatMap((i) => i.tools ?? []) as {
      name: string;
    }[];
    assert.deepEqual(
      tools.filter((t) => t.name !== "get-time"),
      (catalog?.tools ?? []).map(({ name, description, inputSchema }) => ({
        type: "function",
        name,
        description,
        parameters: inputSchema,
        strict: false,
      })),
    );
    assert.equal(tools.filter((t) => t.name === "get-time").length, 1);
    const messages = body!.input.flatMap(
      (i) => i.content?.map((part) => part.text) ?? [],
    );
    assert.ok(messages.includes("Keep this"));
    if (catalog?.instructions)
      assert.equal(
        messages.filter((m) => m === catalog.instructions).length,
        1,
      );
  }
}
test("actual provider serialization preserves native instructions, schemas and names on old and new threads", async () => {
  await assertWire(example);
  await assertWire(undefined);
});

test(
  "full installed Cua catalog matches the model wire payload",
  { skip: process.env.TEST_CUA_DRIVER !== "1" },
  async () => {
    const d = await openCua();
    try {
      const raw = await d.client.listTools();
      const all = [...raw.tools];
      let cursor = raw.nextCursor;
      while (cursor !== undefined) {
        const page = await d.client.listTools({ cursor });
        all.push(...page.tools);
        cursor = page.nextCursor;
      }
      assert.ok(all.length > 0);
      assert.deepEqual(
        d.catalog.tools,
        all.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      );
      assert.equal(d.catalog.instructions, d.client.getInstructions());
      await assertWire(d.catalog);
    } finally {
      await d.close();
    }
  },
);

test("native calls preserve exact arguments and per-call text, structured, error and image results", async () => {
  const seen: Invocation[] = [];
  const devices = new Devices(randomUUID());
  devices.target = () => ({
    id: "test",
    catalog: example,
    call: async (request) => {
      seen.push(request);
      return request.name === "another"
        ? {
            content: [{ type: "text", text: "Fixture refusal" }],
            structuredContent: { reason: "Synthetic" },
            isError: true,
          }
        : {
            content: [
              { type: "text", text: "Fixture content" },
              { type: "image", mimeType: "image/png", data: "AQID" },
              { type: "image", mimeType: "image/jpeg", data: "/9j/AA==" },
            ],
            structuredContent: { width: 23 },
          };
    },
  });
  const provider = new OpenaiAdapter();
  let sent: Parameters<typeof provider.executeLlmRequest>[0] = [];
  provider.executeLlmRequest = async (p, q) => {
    sent = [...p, ...q];
    return {} as Awaited<ReturnType<typeof provider.executeLlmRequest>>;
  };
  const { apiProvider, tools } = deviceTools(devices, provider);
  const args = [
    { app: "  MiXeD  ", nested: null },
    { session: "my session", steps: [{ args: { x: 0, flag: false } }] },
  ];
  const invoke = (i: number) =>
    tools[i][1].execute(tools[i][1].paramsValidator.parse(args[i]));
  assert.match(JSON.stringify(await invoke(0)), /Interrupted/);
  assert.equal(seen.length, 0);
  await apiProvider.executeLlmRequest([], []);
  const results = await Promise.all([invoke(0), invoke(1)]);
  assert.deepEqual(
    seen,
    example.tools.map(({ name }, i) => ({ name, arguments: args[i] })),
  );
  const items = apiProvider.storageAdapter.buildApiItemsFromAssembledInput({
    system: {
      type: LlmLoop.InputPrefixType.Continuation,
      addedToolDefinitions: [],
      systemPromptUpdates: [],
      toolResults: results
        .map((output, i) => ({ output, callId: "call" + i }))
        .reverse(),
    },
    user: { messages: [] },
  });
  await apiProvider.executeLlmRequest([], items);
  const responses = sent
    .map((i) => i.providerApiData)
    .filter((i) => i.type === "function_call_output");
  assert.deepEqual(
    responses.map((i) => i.call_id),
    ["call1", "call0"],
  );
  const error = JSON.stringify(responses[0]),
    image = JSON.stringify(responses[1]);
  assert.match(error, /Fixture refusal/);
  assert.match(error, /Synthetic/);
  assert.match(error, /isError=true/);
  assert.doesNotMatch(error, /image/);
  assert.match(image, /data:image\/png;base64,AQID/);
  assert.match(image, /data:image\/jpeg;base64,/);
  assert.match(image, /Fixture content/);
  assert.match(image, /width/);
  await apiProvider.executeLlmRequest(items, []);
  assert.match(JSON.stringify(sent), /Fixture refusal.*Fixture content/);
  assert.doesNotMatch(JSON.stringify(sent), /AQID|input_image/);
  const nextTurn = deviceTools(devices, provider);
  await nextTurn.apiProvider.executeLlmRequest(items, []);
  assert.doesNotMatch(
    JSON.stringify([items, sent]),
    /AQID|Fixture content|Fixture refusal/,
  );
});

test("only bounded recent text survives on later steps, with truncation visible", async () => {
  const devices = new Devices(randomUUID());
  let count = 0;
  devices.target = () => ({
    id: "test",
    catalog: example,
    call: async () => ({
      content: [
        { type: "text", text: "State-" + ++count + "x".repeat(5000) + "Tail" },
      ],
    }),
  });
  const provider = new OpenaiAdapter();
  let prior = "",
    fresh = "";
  provider.executeLlmRequest = async (p, q) => {
    prior = JSON.stringify(p);
    fresh = JSON.stringify(q);
    return {} as Awaited<ReturnType<typeof provider.executeLlmRequest>>;
  };
  const { tools, apiProvider } = deviceTools(devices, provider);
  const history: Parameters<typeof provider.executeLlmRequest>[0] = [];
  await apiProvider.executeLlmRequest([], []);
  for (let i = 1; i <= 8; i++) {
    const output = await tools[0][1].execute({});
    const input = apiProvider.storageAdapter.buildApiItemsFromAssembledInput({
      system: {
        type: LlmLoop.InputPrefixType.Continuation,
        addedToolDefinitions: [],
        systemPromptUpdates: [],
        toolResults: [{ output, callId: "call" + i }],
      },
      user: { messages: [] },
    });
    await apiProvider.executeLlmRequest(history, input);
    assert.ok(fresh.includes("State-" + i + "x".repeat(5000) + "Tail"));
    history.push(...input);
  }
  assert.deepEqual(
    prior.match(/State-\d/g),
    [2, 3, 4, 5, 6, 7].map((i) => "State-" + i),
  );
  assert.match(prior, /Earlier result truncated/);
  assert.doesNotMatch(prior, /Tail/);
  assert.doesNotMatch(JSON.stringify(history), /State-/);
});
