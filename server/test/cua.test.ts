import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { controls } from "../../connector/src/mac.ts";
import { action, device, type Action } from "../../connector/src/protocol.ts";
import { OpenaiAdapter } from "../../core/src/providers/OpenaiAdapter.ts";
import { LlmLoop } from "../../core/src/design/agent.ts";
import { Devices } from "../src/devices.ts";
import { deviceTools } from "../src/deviceTools.ts";

const native = { pid: 123, window_id: 456 };
const inspect = { type: "inspect_window", ...native, query: "" } as const;
const jpeg = "/9j/AA==";
test("list_windows forwards exactly one original filter and preserves all Cua rows in order", async () => {
  const windows = [
    {
      ...native,
      app_name: "Fixture",
      is_on_screen: false,
      bounds: { width: 100, height: 200 },
    },
    {
      pid: 72,
      window_id: 9,
      app_name: "Other",
      kind: "window_sharing_indicator",
    },
  ];
  for (const app of [" MiXeD Name ", "  ", "org.example.App", ""]) {
    const calls: unknown[] = [];
    const execute = controls(async (name, args) => {
      calls.push({ name, args });
      return { content: [], structuredContent: { windows } };
    });
    const r = await execute(
      action.parse({ type: "list_windows", app }),
      new AbortController().signal,
    );
    assert.deepEqual(calls, [
      {
        name: "list_windows",
        args: { session: "Workflows", ...(app === "" ? {} : { app }) },
      },
    ]);
    assert.ok("observation" in r);
    assert.deepEqual(
      r.observation.split("\n").map((line) => JSON.parse(line)),
      windows,
    );
  }
});

test("list_apps is explicit, makes one call and bounds app metadata", async () => {
  const calls: unknown[] = [];
  const apps = [
    {
      name: "Fixture",
      bundle_id: "org.example.app",
      running: true,
      pid: 34,
      launch_path: "private-path",
      last_used: "private-history",
    },
    ...Array(1000).fill({
      name: "Other",
      bundle_id: "org.example.other",
      running: false,
    }),
  ];
  const execute = controls(async (name, args) => {
    calls.push({ name, args });
    return { content: [], structuredContent: { apps } };
  });
  const r = await execute(
    action.parse({ type: "list_apps" }),
    new AbortController().signal,
  );
  assert.deepEqual(calls, [
    { name: "list_apps", args: { session: "Workflows" } },
  ]);
  assert.ok("observation" in r && r.observation.length <= 16000);
  assert.deepEqual(JSON.parse(r.observation.split("\n")[1]), [
    "Fixture",
    "org.example.app",
    34,
    true,
  ]);
  assert.doesNotMatch(r.observation, /private-/);
  assert.match(r.observation, /Truncated/);
});

test("empty or refused window results trigger no retries or app lookups", async () => {
  for (const isError of [false, true]) {
    const calls: string[] = [];
    const execute = controls(async (name) => {
      calls.push(name);
      return {
        isError,
        content: [{ type: "text", text: "Refused" }],
        structuredContent: { windows: [] },
      };
    });
    const r = await execute(
      { type: "list_windows", app: "Fixture" },
      new AbortController().signal,
    );
    assert.deepEqual(calls, ["list_windows"]);
    assert.deepEqual(
      r,
      isError
        ? { error: "Cua Refused" }
        : { observation: "No matching windows" },
    );
  }
});

function fixture() {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const control = controls(async (name, args) => {
    calls.push({ name, args });
    if (name === "get_window_state")
      return {
        structuredContent: {
          ...native,
          snapshot_id: "s00000001",
          screenshot_width: 300,
          screenshot_height: 200,
        },
        content: [
          { type: "text", text: "AXButton Test" },
          { type: "image", mimeType: "image/jpeg", data: jpeg },
        ],
      };
    if (name === "browser_click")
      return {
        isError: true,
        structuredContent: { code: "target_missing" },
        content: [{ type: "text", text: "Refused" }],
      };
    return { content: [{ type: "text", text: "ok" }] };
  });
  const run = (a: Action) =>
    control(action.parse(a), new AbortController().signal);
  async function view(a: Action = inspect) {
    const r = await run(a);
    assert.ok("view" in r && r.view);
    return r.view;
  }
  return { calls, run, view };
}
test("Cua accepts exact observed windows, consumes views and never retries into a foreground route", async () => {
  const { calls, run, view } = fixture();
  const id = await view();
  const click = {
    type: "click",
    view: id,
    x: 15,
    y: 16,
    button: "double",
  } as const;
  await run(click);
  assert.deepEqual(calls.at(-1), {
    name: "click",
    args: {
      session: "Workflows",
      ...native,
      x: 15,
      y: 16,
      count: 2,
      button: "left",
      delivery_mode: "background",
      scope: "window",
    },
  });
  assert.ok("error" in (await run(click)));
  assert.ok("error" in (await run({ ...click, view: await view(), x: 300 })));
  assert.equal(calls.filter((c) => c.name === "click").length, 1);
  await run({ type: "move", view: await view(), x: 5, y: 10 });
  assert.deepEqual(calls.at(-1)?.args.target, { kind: "window", ...native });
  assert.equal(calls.at(-1)?.args.scope, undefined);
  const previous = await view();
  await view();
  assert.ok("error" in (await run({ ...click, view: previous })));
  await run({
    type: "press_element",
    view: await view(),
    element_token: "s00000001:2",
  });
  assert.equal(calls.at(-1)?.args.element_token, "s00000001:2");
  assert.ok(
    "error" in
      (await run({
        type: "set_value",
        view: await view(),
        element_token: "s00000002:2",
        text: "test",
      })),
  );
  await run({ type: "type", view: await view(), text: "Привет" });
  assert.equal(calls.at(-1)?.name, "type_text");
  await run({
    type: "key",
    view: await view(),
    key: "a",
    modifiers: ["command"],
  });
  assert.deepEqual(calls.at(-1)?.args.modifiers, ["cmd"]);
  for (const { args, name } of calls.filter(
    (c) => c.name !== "get_window_state",
  )) {
    assert.equal(args.delivery_mode, "background");
    if (name !== "move_cursor") assert.equal(args.window_id, native.window_id);
  }
});
test("tab actions keep independent Cua targets and refuse cross-surface or unauthorized requests", async () => {
  const { run, view, calls } = fixture();
  const tab = {
    type: "inspect_tab",
    target_id: "browser",
    tab_id: "one",
    query: "",
  } as const;
  const one = await view(tab),
    two = await view({ ...tab, tab_id: "two" });
  await run({
    type: "tab_type",
    view: one,
    ref: "field",
    text: "fixture",
    replace: true,
  });
  assert.equal(calls.at(-1)?.args.tab_id, "one");
  const error = await run({
    type: "tab_click",
    view: two,
    ref: "link",
    button: "left",
  });
  assert.match(JSON.stringify(error), /target_missing/);
  assert.equal(calls.at(-1)?.args.tab_id, "two");
  assert.equal(calls.at(-1)?.args.delivery_mode, "background");
  assert.equal(calls.length, 4);
  assert.ok("error" in (await run({ type: "prepare_browser", ...native })));
  assert.ok(
    "error" in
      (await run({ type: "type", view: await view(tab), text: "test" })),
  );
  assert.equal(calls.length, 5);
  for (const invalid of [
    { type: "screenshot" },
    { type: "click", x: 1, y: 1, button: "left" },
    { ...inspect, delivery_mode: "foreground" },
    { type: "run_script" },
    { type: "tab_navigate", view: one, url: "file:///etc/passwd" },
  ])
    assert.equal(action.safeParse(invalid).success, false);
  assert.equal(
    device.safeParse({
      id: "old",
      name: "old",
      platform: "macOS",
      tools: ["computer_use"],
    }).success,
    false,
  );
});
test("live model requests get fresh strict schemas once, including legacy and previously disabled histories", async () => {
  process.env.ACCESS_TOKEN = "synthetic";
  const provider = new OpenaiAdapter();
  const devices = new Devices(randomUUID());
  const base = LlmLoop.baseTools().map(([def]) => def);
  const legacy = {
    name: "computer_use",
    description: "physical pointer",
    parameters: { type: "object" },
  };
  for (const enabled of [true, false])
    for (const old of [[], [legacy, legacy]]) {
      const { apiProvider } = deviceTools(
        enabled ? devices : undefined,
        provider,
      );
      const prefix = provider.storageAdapter.buildApiItemsFromAssembledInput({
        system: {
          type: LlmLoop.InputPrefixType.Reset,
          systemPrompt: ["keep me"],
          addedToolDefinitions: [...base, ...old],
        },
        user: { messages: [] },
      });
      const previous = JSON.stringify(prefix);
      provider.executeLlmRequest = async (p, q) => {
        const definitions = [...p, ...q]
          .flatMap((i) =>
            i.providerApiData.type === "additional_tools"
              ? i.providerApiData.tools
              : [],
          )
          .filter((t) => t.type === "function");
        assert.deepEqual(
          definitions.map((t) => t.name).sort(),
          enabled ? ["computer_use", "get-time", "list_devices"] : ["get-time"],
        );
        assert.ok(JSON.stringify(p).includes("keep me"));
        assert.ok(!JSON.stringify(p).includes("physical pointer"));
        if (enabled) {
          const computer = definitions.find((t) => t.name === "computer_use")!;
          assert.equal(computer.strict, true);
          assert.match(
            computer.description!,
            /Before reporting content, use inspect_window/,
          );
          assert.match(JSON.stringify(computer.parameters), /list_apps/);
          assert.match(JSON.stringify(computer.parameters), /inspect_tab/);
          assert.match(JSON.stringify(computer.parameters), /inspect_window/);
        }
        return {} as Awaited<ReturnType<typeof provider.executeLlmRequest>>;
      };
      await apiProvider.executeLlmRequest(prefix, []);
      assert.equal(JSON.stringify(prefix), previous);
    }
});
test("one-shot observation data reaches only the next model step and interrupted actions cannot dispatch", async (t) => {
  process.env.ACCESS_TOKEN = "fake";
  const provider = new OpenaiAdapter();
  const devices = new Devices(randomUUID());
  const view = randomUUID();
  const mock = t.mock.method(devices, "computerUse", async () => ({
    view,
    width: 300,
    height: 200,
    observation: "AXSecretFixture",
    jpeg,
  }));
  const { apiProvider, tools } = deviceTools(devices, provider);
  const execute = tools[1][1].execute;
  const params = { deviceId: "mac", action: inspect };
  assert.match(JSON.stringify(await execute(params)), /Interrupted/);
  assert.equal(mock.mock.callCount(), 0);
  const seen: string[] = [];
  provider.executeLlmRequest = async (p, q) => {
    seen.push(JSON.stringify([...p, ...q]));
    return {} as Awaited<ReturnType<typeof provider.executeLlmRequest>>;
  };
  await apiProvider.executeLlmRequest([], []);
  const output = await execute(params);
  const items = provider.storageAdapter.buildApiItemsFromAssembledInput({
    system: {
      type: LlmLoop.InputPrefixType.Continuation,
      systemPromptUpdates: [],
      addedToolDefinitions: [],
      toolResults: [{ callId: "call", output }],
    },
    user: { messages: [] },
  });
  await apiProvider.executeLlmRequest([], items);
  await apiProvider.executeLlmRequest(items, []);
  assert.equal(mock.mock.callCount(), 1);
  assert.ok(
    seen[1].includes("AXSecretFixture") &&
      seen[1].includes(jpeg) &&
      seen[1].includes(view),
  );
  assert.ok(!seen[2].includes("AXSecretFixture") && !seen[2].includes(jpeg));
  assert.ok(!JSON.stringify(items).includes(jpeg));
});
