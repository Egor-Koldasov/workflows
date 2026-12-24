import { randomUUID } from "node:crypto";
import {
  readFileSync,
  cpSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "../../core/src/engine.ts";
import { Journal } from "../../core/src/journal.ts";
import {
  Toolbox,
  namespace,
  registeredTools,
  registrations,
  system,
  user,
  type Device,
} from "../../core/src/tools.ts";
import { clean } from "../../core/src/telemetry.ts";
import type { Generate, Message } from "../../core/src/model.ts";
import { fixtureResponse, provider, type Reply } from "./provider.ts";
import { table, turns } from "./prefix.ts";
import type { Scenario, Trial, Action } from "./types.ts";

export const root = fileURLToPath(new URL("../../core/", import.meta.url));
const sample: Device = {
  id: "fixture",
  name: "Sample",
  instructions: "revision one",
  online: () => true,
  tools: [
    { name: "read_sample", inputSchema: { type: "object", properties: {} } },
  ],
  call: async () => ({
    type: "content",
    value: [
      { type: "text", text: "X".repeat(9000) + "sample_end" },
      {
        type: "file",
        mediaType: "image/png",
        data: { type: "data", data: "AQID" },
      },
    ],
  }),
};
async function seed(s: Scenario, store: Journal, owner: string) {
  if (!s.setup) return;
  const { fixtures: f } = await import("./visibility.ts");
  const old = {
    id: randomUUID(),
    text:
      s.setup === "checkpoint"
        ? f.prior
        : s.setup === "tool"
          ? "Check the time."
          : "Load the nightwatch skill.",
  };
  await store.enqueue(owner, old);
  const key = randomUUID();
  await store.claim(owner, key);
  const prompt = readFileSync(join(root, "prompt.md"), "utf8");
  const tools = new Toolbox(root, []).updates([]);
  await store.append(owner, key, {
    kind: "config",
    prompt,
    messages: [system(prompt), ...tools],
  });
  await store.append(owner, key, {
    kind: "input",
    inputs: [old],
    messages: [user(old.text)],
  });
  if (s.setup === "checkpoint") {
    await store.append(owner, key, {
      kind: "checkpoint",
      prompt,
      messages: [
        system(prompt),
        { role: "assistant", content: [{ type: "text", text: f.handoff }] },
        ...tools,
      ],
    });
  } else {
    const bad = s.setup === "failed";
    const call = {
      toolCallId: "fixture",
      toolName: bad ? "load_skill" : "get_time",
    };
    await store.append(owner, key, {
      kind: "assistant",
      messages: [
        {
          role: "assistant",
          content: [
            {
              ...call,
              type: "tool-call",
              input: bad ? JSON.stringify({ name: f.skill }) : "{}",
            },
          ],
        },
      ],
    });
    await store.append(owner, key, {
      kind: "result",
      messages: [
        {
          role: "tool",
          content: [
            {
              ...call,
              type: "tool-result",
              output: bad
                ? { type: "error-text", value: f.failure }
                : { type: "text", value: f.timestamp },
            },
          ],
        },
      ],
    });
  }
  const status = s.setup === "failed" ? "failed" : "idle";
  const problem = status === "failed" ? f.problem : undefined;
  await store.release(owner, key, status, problem);
  return { status, problem };
}

function actions(messages: Message[]): Action[] {
  const calls = new Map<string, { name: string; args: unknown }>();
  const results: Action[] = [];
  for (const m of messages) {
    if (m.role === "assistant")
      for (const p of m.content)
        if (p.type === "tool-call") {
          let args = p.input;
          if (typeof args === "string")
            try {
              args = JSON.parse(args);
            } catch {}
          calls.set(p.toolCallId, { name: p.toolName, args });
        }
    if (m.role === "tool")
      for (const p of m.content)
        if (p.type === "tool-result") {
          const call = calls.get(p.toolCallId);
          if (call) results.push({ ...call, output: p.output });
        }
  }
  return results;
}
export const limits = {
  ranking: 8,
  visibility: 3,
  wire: 7,
  cache: 3,
  timeoutMs: 90000,
};
export async function execute(
  store: Journal,
  s: Scenario,
  seedId: string,
  script?: "live" | ((step: number, device?: Device) => Reply),
) {
  const owner = "eval:" + randomUUID();
  const t: Trial = {
    id: s.id,
    candidate: s.candidate,
    suite: s.suite,
    status: "ok",
    final: "",
    actions: [],
    attempts: [],
  };
  const wire = s.id === "wire";
  if (!wire && !script)
    throw Error("Explicit live opt-in or fixture transport required");
  const dir = wire ? mkdtempSync(join(tmpdir(), "workflows-eval-")) : root;
  const device = wire ? { ...sample } : s.makeDevice?.();
  const signal = AbortSignal.timeout(limits.timeoutMs);
  const limit =
    s.suite === "prefix"
      ? wire
        ? limits.wire
        : limits.cache
      : limits[s.suite];
  const fake = wire
    ? (step: number) =>
        fixtureResponse(
          step === 1
            ? {
                name: "read_sample",
                args: {},
                namespace: namespace(sample).name,
              }
            : { text: step === 5 ? "synthetic handoff" : "complete" },
          step,
          step === 4 ? 90000 : 300,
        )
    : typeof script === "function"
      ? (step: number) => fixtureResponse(script(step, device), step)
      : undefined;
  const run = provider(t.attempts, signal, limit, fake);
  const generate: Generate = async (req) => {
    if (signal.aborted) {
      t.status = "timeout";
      t.error = "timeout";
      throw Error("timeout");
    }
    let request = req;
    if (s.candidate !== "current") {
      // Change only the candidate's instructions in a copy. No mutation
      // of the journal, catalog, active devices or application code.
      const { guidance } = await import("./ranking.ts");
      const prompt = structuredClone(req.prompt);
      for (const tool of registrations(prompt))
        if (tool.type === "namespace")
          tool.description = guidance(s.candidate, tool.description);
      request = { ...req, prompt, tools: registeredTools(prompt) };
    }
    try {
      const answer = await run(request);
      if (!answer.calls.length && req.purpose === "answer")
        t.final = answer.text;
      return answer;
    } catch (e) {
      t.status = signal.aborted
        ? "timeout"
        : e instanceof Error && e.message === "step limit"
          ? "limit"
          : "error";
      t.error =
        t.status === "error"
          ? (t.attempts.at(-1)?.error ??
            "Provider unavailable or stream incomplete")
          : t.status;
      throw Error(t.error);
    }
  };
  try {
    t.setup = await seed(s, store, owner);
    if (wire) {
      cpSync(join(root, "skills"), join(dir, "skills"), { recursive: true });
      writeFileSync(join(dir, "prompt.md"), "first prompt");
      writeFileSync(join(dir, "disabled-tools.json"), "[]");
    }
    const inputs = wire
      ? [
          s.question,
          "Again.",
          "Continue.",
          "After compaction.",
          "Another turn.",
        ]
      : s.id === "cache"
        ? [table(seedId), ...turns]
        : [s.question];
    for (const [i, text] of inputs.entries()) {
      if (wire && i === 1) {
        writeFileSync(join(dir, "prompt.md"), "revised prompt");
        writeFileSync(join(dir, "disabled-tools.json"), '["read_sample"]');
      }
      if (wire && i === 2) {
        device!.instructions = "revision two";
        writeFileSync(join(dir, "disabled-tools.json"), "[]");
      }
      // Recreate the worker between turns to force a journal round trip.
      const engine = new Engine({
        store,
        root: dir,
        devices: () => (device ? [device] : []),
        ready: () => true,
        generate,
        notify: () => {},
      });
      try {
        await engine.send(owner, { id: randomUUID(), text });
        await engine.idle(owner);
      } finally {
        await engine.close();
      }
      const head = await store.heads.findOne({ _id: owner });
      if (!head || head.status !== "idle" || head.queue.length) {
        if (t.status === "ok") {
          t.status = "error";
          t.error = "Agent did not finish";
        }
        break;
      }
    }
    const head = await store.heads.findOne({ _id: owner });
    if (head) {
      t.history = await store.load(head);
      t.actions = actions(t.history.flatMap((e) => e.messages));
    }
    return clean(t, true);
  } finally {
    if (wire) rmSync(dir, { recursive: true, force: true });
  }
}
