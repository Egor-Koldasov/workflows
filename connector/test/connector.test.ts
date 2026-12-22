import { clean } from "../../core/src/telemetry.ts";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { runBash, bash } from "../src/bash.ts";
import { openCua } from "../src/cua.ts";
import {
  namespace,
  Toolbox,
  registeredTools,
  user,
} from "../../core/src/tools.ts";
import { openai } from "../../core/src/model.ts";

test("Bash runs on connector, removes inherited credentials and bounds time, output and cancellation", async () => {
  const run = (command: string, timeoutMs = 2000) =>
    runBash({ command, timeoutMs }, AbortSignal.timeout(3000));
  process.env.CONNECTOR_TOKEN = "synthetic-credential";
  const result = await run("printf '%s' ok; test -z \"$CONNECTOR_TOKEN\"");
  assert.ok(!("error" in result));
  assert.equal(result.structuredContent?.stdout, "ok");
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(await run("sleep 9", 150)), /Timed out/);
  const controller = new AbortController();
  const working = runBash({ command: "sleep 9" }, controller.signal);
  controller.abort();
  assert.match(JSON.stringify(await working), /Canceled/);
  const large = await run("yes abc | head -c 1500000");
  assert.match(JSON.stringify(large), /exceeded/);
});
test(
  "installed Cua schemas and Bash reach OpenAI SDK unchanged inside one device namespace",
  { skip: process.env.TEST_CUA_DRIVER !== "1" },
  async () => {
    const driver = await openCua();
    try {
      const device = {
        ...driver.catalog,
        id: "synthetic",
        name: "fixture",
        tools: [...driver.catalog.tools, bash],
        call: async () => {
          throw Error("no dispatch");
        },
        online: () => true,
      };
      const box = new Toolbox("../core", [device]);
      const prompt = clean([...box.updates([]), user("test")]);
      let wire: any;
      const generate = openai(
        () => "fake",
        async (_, o) => {
          wire = JSON.parse(String(o?.body));
          return new Response(
            'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"ok"}\n\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      );
      await generate({
        prompt,
        tools: registeredTools(prompt),
        purpose: "answer",
        signal: AbortSignal.timeout(4000),
      });
      const group = wire.input
        .find((i: any) => i.type === "additional_tools")
        .tools.find((i: any) => i.type === "namespace");
      assert.equal(group.name, namespace(device).name);
      assert.ok(group.description.includes(driver.catalog.instructions ?? ""));
      assert.deepEqual(
        group.tools,
        device.tools.map((t) => ({
          type: "function",
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
          strict: false,
        })),
      );
    } finally {
      await driver.close();
    }
  },
);
