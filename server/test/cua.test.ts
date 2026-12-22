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

  const legacy = ["computer_use", "list_devices"].map((name) => ({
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
    const { apiProvider } = deviceTools(devices.target(), p, undefined, prefix);
    const postfix = apiProvider.storageAdapter.buildApiItemsFromAssembledInput({
      system: {
        type: LlmLoop.InputPrefixType.Continuation,
        systemPromptUpdates: [],
        addedToolDefinitions: [],
        toolResults: [],
      },
      user: { messages: [] },
    });
    await apiProvider.executeLlmRequest(prefix, postfix);
    assert.deepEqual(
      body!.input.slice(0, prefix.length),
      prefix.map((i) => i.providerApiData),
    );

    assert.equal(JSON.stringify(prefix), before);
    const tools = body!.input.flatMap((i) => i.tools ?? []) as {
      name: string;
    }[];
    assert.deepEqual(
      tools.filter(
        (t) => t.name !== "get-time" && !old.some((o) => o.name === t.name),
      ),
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
    if (!catalog) {
      const offline = messages.filter((m) =>
        m?.includes("Cua connection: offline"),
      );
      assert.equal(offline.length, old.length ? 1 : 0);
    }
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
  const { apiProvider, tools } = deviceTools(devices.target(), provider);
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
  assert.deepEqual(sent, items);
  const nextTurn = deviceTools(devices.target(), provider, undefined, items);
  await nextTurn.apiProvider.executeLlmRequest(items, []);
  assert.deepEqual(sent, items);
  assert.match(JSON.stringify(sent), /AQID/);
});

test("same-device reconnect appends changed instructions once and leaves saved schemas and legacy receipts intact", async () => {
  const devices = new Devices(randomUUID());
  let catalog: Catalog = example;
  devices.target = () => ({
    id: "fixture",
    catalog,
    call: async () => {
      throw Error("Unexpected dispatch");
    },
  });
  const provider = new OpenaiAdapter();
  const history: Parameters<typeof provider.executeLlmRequest>[0] =
    provider.storageAdapter.buildApiItemsFromAssembledInput({
      system: {
        type: LlmLoop.InputPrefixType.Continuation,
        systemPromptUpdates: [],
        addedToolDefinitions: [
          { name: "computer_use", parameters: { type: "object" } },
        ],
        toolResults: [
          {
            callId: "legacy",
            output: { observation: "historical", isError: false },
          },
        ],
      },
      user: { messages: [] },
    });
  const receipt = JSON.stringify(history[1]);
  const turn = (online = true) => {
    const { apiProvider, tools } = deviceTools(
      online ? devices.target() : undefined,
      provider,
      undefined,
      history,
    );
    const suffix = apiProvider.storageAdapter.buildApiItemsFromAssembledInput({
      system: {
        type: LlmLoop.InputPrefixType.Continuation,
        addedToolDefinitions: [],
        systemPromptUpdates: [],
        toolResults: [],
      },
      user: { messages: [] },
    });
    history.push(...suffix);
    return { suffix, apiProvider, tools };
  };
  assert.match(JSON.stringify(turn(false).suffix), /Cua connection: offline/);
  assert.deepEqual(turn(false).suffix, []);
  const initial = JSON.stringify(turn().suffix);
  assert.match(initial, /Verify navigation/);
  assert.match(initial, /Driver initialization fixture/);
  const original = JSON.stringify(history);
  const length = history.length;
  assert.deepEqual(turn().suffix, []);
  catalog = { ...example, instructions: "Changed instructions." };
  const update = turn().suffix;
  assert.equal(update.length, 1);
  assert.match(JSON.stringify(update), /Changed instructions/);
  assert.deepEqual(turn().suffix, []);
  catalog = {
    tools: [{ ...example.tools[0], inputSchema: { type: "object" } }],
  };
  const { suffix, tools, apiProvider } = turn();
  assert.doesNotMatch(JSON.stringify(suffix), /additional_tools/);
  assert.deepEqual(turn().suffix, []);
  provider.executeLlmRequest = async () => ({ output: [] }) as never;
  await apiProvider.executeLlmRequest(history, []);
  assert.match(JSON.stringify(await tools[0][1].execute({})), /unavailable/);
  assert.equal(JSON.stringify(history.slice(0, length)), original);
  assert.equal(JSON.stringify(history[1]), receipt);
});
