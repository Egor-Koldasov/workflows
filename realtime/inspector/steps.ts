import { find, type Item } from "./model.ts";

// Join by physical order within a delegation, including pre-step traces.
export function requests(item: Item) {
  const rows = item.rows.map((r) => r.data);
  const starts = rows.flatMap((r, i) =>
    r.event === "backend.request" ? [i] : [],
  );
  return starts.map((start, i) => {
    const span = rows.slice(start, starts[i + 1]);
    const prior = rows[start].body
      ? []
      : rows
          .slice(0, start)
          .filter((r) =>
            ["backend.response", "tool.call", "tool.result"].includes(r.event),
          );
    return {
      request: rows[start],
      ...(!rows[start].body && {
        initial_input: find(item, "backend.input"),
        prior_step_records: prior,
      }),
      response: span.find((r) => r.event === "backend.response"),
      tools: span.filter(
        (r) => r.event === "tool.call" || r.event === "tool.result",
      ),
      error: span.find((r) => r.event === "backend.error"),
      final: span.find((r) => r.event === "backend.final"),
      live_update: span.find((r) => r.event === "live.update"),
    };
  });
}
export function selectedStep(item: Item, index: number) {
  return requests(item).at(index);
}
export const limitation = (body: unknown) =>
  body
    ? "Model-facing fields only. Reasoning and unsupported items are omitted. Text may be redacted or clipped."
    : "Older trace. Follow-up inputs are inferred from prior steps. Instructions, tool schemas, skill bodies and full API messages are not recorded. Text may be redacted or clipped.";
