import { clean } from "../../core/src/telemetry.ts";
import { modelName } from "../../core/src/model.ts";
import { Toolbox, qualified } from "../../core/src/tools.ts";
import type { Engine } from "../../core/src/engine.ts";
import type { Entry, Thread } from "./contract.ts";

export async function view(
  engine: Engine,
  owner: string,
  technical: boolean,
): Promise<Thread> {
  const { store, root, devices } = engine.options;
  const head = await store.heads.findOne({ _id: owner });
  const records = head ? await store.load(head) : [];
  const queue = head?.queue ?? [];
  const active = engine.current(owner);
  const entries: Entry[] = [];
  const tools = new Map<string, Extract<Entry, { role: "tool" }>>();
  for (const record of records) {
    if (record.kind === "checkpoint" || record.kind === "config") continue;
    for (const [i, m] of record.messages.entries()) {
      if (m.role === "system") continue;
      for (const [j, p] of m.content.entries()) {
        const id = record.id + "-" + i + "-" + j;
        if (p.type === "text" && m.role !== "tool")
          entries.push({ id, role: m.role, text: p.text });
        if (p.type === "tool-call") {
          const item = {
            id,
            role: "tool" as const,
            name: qualified(p),
            input:
              typeof p.input === "string" ? p.input : JSON.stringify(p.input),
          };
          tools.set(p.toolCallId, item);
          entries.push(item);
        }
        if (p.type === "tool-result") {
          const item = tools.get(p.toolCallId);
          if (item)
            item.output =
              p.output.type === "content"
                ? p.output.value
                    .map((v) =>
                      v.type === "text" ? v.text : "[Image in JSON]",
                    )
                    .join("\n")
                : p.output.type === "text" || p.output.type === "error-text"
                  ? p.output.value
                  : JSON.stringify(p.output);
        }
      }
    }
  }
  if (active?.draft)
    entries.push({
      role: "assistant",
      id: active.turn,
      text: clean(active.draft),
    });
  for (const input of queue)
    if (!input.submitted)
      entries.push({
        role: "user",
        id: input.id,
        text: input.text,
        queued: true,
      });
  const blocked = !!queue.length && !engine.ready();
  return {
    revision: (head?.revision ?? 0) + (active?.draft.length ?? 0),
    entries,
    status: blocked ? "failed" : (head?.status ?? "idle"),
    problem: blocked
      ? (engine.options.issue?.() ?? "Check Workflows model access.") +
        " Messages are queued."
      : head?.problem,
    activeId: active?.turn,
    setup: {
      model: modelName,
      tools: new Toolbox(root, devices(owner)).active(),
    },
    ...(technical && { raw: { items: clean(records, true), queue } }),
  };
}
