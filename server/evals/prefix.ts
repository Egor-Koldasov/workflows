import type { Attempt, Grade, Scenario, Trial } from "./types.ts";
export const protocol: Scenario = {
  suite: "prefix",
  id: "wire",
  candidate: "current",
  question: "Read the synthetic sample.",
};
export const reuse: Scenario = {
  suite: "prefix",
  id: "cache",
  candidate: "current",
  question: "Read the table and reply only OK. Do not call tools.",
};

export function table(seed: string) {
  return (
    "Batch " +
    seed +
    "\n" +
    Array.from(
      { length: 220 },
      (_, n) =>
        "Observation " + n + " | sector " + (n % 17) + " | value " + n * 23,
    ).join("\n") +
    "\n" +
    reuse.question
  );
}
export const turns = ["Reply only READY.", "Reply only DONE."];
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
export function extendsRequest(a: Attempt, b: Attempt) {
  const { input: previous, ...settings } = a.request;
  const { input: next, ...other } = b.request;
  return (
    !!a.wire &&
    !!b.wire &&
    a.wire.input === b.wire.prior &&
    a.wire.settings === b.wire.settings &&
    same(settings, other) &&
    next.length > previous.length &&
    same(previous, next.slice(0, previous.length))
  );
}

type Item = Record<string, unknown>;
function items(a: Attempt, start = 0) {
  return a.request.input.slice(start) as Item[];
}
function catalog(a: Attempt, start = 0) {
  const tools = items(a, start).find((m) => m.type === "additional_tools")
    ?.tools as Item[] | undefined;
  return tools?.find(
    (t) =>
      t.type === "namespace" &&
      Array.isArray(t.tools) &&
      t.tools.some((f) => f.name === "read_sample"),
  )?.name;
}
function enabled(a: Attempt, start: number, ns?: unknown) {
  const names = [
    "get_time",
    "load_skill",
    ...(ns ? [String(ns) + ".read_sample"] : []),
  ];
  return items(a, start).some(
    (m) =>
      m.role === "developer" &&
      String(m.content).includes(
        "Only these tools are enabled: " + JSON.stringify(names) + ".",
      ),
  );
}
function completePair(a: Attempt, ns: unknown) {
  const input = items(a);
  const call = input.findIndex(
    (m) =>
      m.type === "function_call" &&
      m.namespace === ns &&
      m.name === "read_sample" &&
      m.arguments === "{}",
  );
  const result = input[call + 1];
  return (
    call >= 0 &&
    !!input[call].call_id &&
    result?.type === "function_call_output" &&
    result.call_id === input[call].call_id &&
    same(result.output, [
      { type: "input_text", text: "X".repeat(9000) + "sample_end" },
      { type: "input_image", image_url: "data:image/png;base64,AQID" },
    ])
  );
}

export function gradeWire(t: Trial): Grade {
  const [call, result, edited, revised, summary, reset, last] = t.attempts;
  if (
    t.status !== "ok" ||
    t.attempts.length !== 7 ||
    !t.history?.length ||
    t.attempts.some((a) => !a.wire || !Array.isArray(a.request?.input))
  )
    return {
      label: "missing evidence",
      score: null,
      explanation: "Expected seven recorded steps and the journal.",
    };
  const raw = (a: Attempt) => JSON.stringify(a.request.input);
  const checkpoint = t.history.findIndex((r) => r.kind === "checkpoint");
  const ns = catalog(call);
  const added = catalog(revised, edited.request.input.length);
  const checks = {
    "developer messages, no top-level instructions": t.attempts.every(
      (a) =>
        !Object.hasOwn(a.request, "instructions") &&
        (a.request.input[0] as { role?: string })?.role === "developer" &&
        !(a.request.input as { role?: string }[]).some(
          (m) => m.role === "system",
        ),
    ),
    "full prompt, initial tools":
      items(call)[0]?.content === "first prompt" &&
      !!ns &&
      enabled(call, 0, ns),
    "call, text and image":
      extendsRequest(call, result) && completePair(result, ns),
    "restart, diff, disabled tool":
      extendsRequest(result, edited) &&
      raw(edited).includes("-first prompt") &&
      raw(edited).includes("+revised prompt") &&
      enabled(edited, result.request.input.length),
    "new registration":
      extendsRequest(edited, revised) &&
      !!added &&
      ns !== added &&
      enabled(revised, edited.request.input.length, added) &&
      raw(revised).includes("revision two") &&
      raw(revised).includes("revision one"),
    "summary after closed calls":
      summary.purpose === "summary" &&
      checkpoint > 0 &&
      completePair(summary, ns) &&
      !raw(summary).includes("first prompt"),
    "new context":
      items(reset)[0]?.content === "revised prompt" &&
      items(reset)[1]?.role === "assistant" &&
      items(reset)[1]?.content === "Conversation handoff:\nsynthetic handoff" &&
      catalog(reset) === added &&
      enabled(reset, 0, added) &&
      !raw(reset).includes("sample_end") &&
      !raw(reset).includes("first prompt") &&
      raw(reset).includes("revision two"),
    "post-checkpoint restart": extendsRequest(reset, last),
  };
  const failed = Object.keys(checks).filter(
    (k) => !checks[k as keyof typeof checks],
  );
  return {
    score: failed.length ? 0 : 100,
    label: failed.length ? "diverged" : "stable",
    explanation: (failed.length ? failed : Object.keys(checks)).join(", "),
  };
}

export function gradeCache(t: Trial): Grade {
  const [cold, ...warm] = t.attempts;
  if (
    t.status !== "ok" ||
    warm.length !== 2 ||
    t.attempts.some((a) => a.outcome !== "response.completed" || !a.input)
  )
    return {
      label: "incomplete probe",
      score: null,
      explanation:
        "Expected three successful provider responses with input usage.",
    };
  if (!warm.every((a, i) => extendsRequest(t.attempts[i], a)))
    return {
      label: "prefix changed",
      score: null,
      explanation: "Not eligible for reuse comparison.",
    };
  if (!cold.input || cold.input < 1024)
    return {
      label: "short prefix",
      score: null,
      explanation: "Initial input below 1,024 tokens.",
    };
  const sum = (key: "input" | "cached" | "written") =>
    warm.reduce((n, a) => n + (a[key] ?? 0), 0);
  const missing = warm.some((a) => a.cached == null || a.cached > a.input!);
  const metrics = {
    coldInput: cold.input,
    ...(cold.cached != null && { coldCached: cold.cached }),
    ...(cold.written != null && { coldWritten: cold.written }),
    warmInput: sum("input"),
    ...(!missing && { warmCached: sum("cached") }),
    ...(warm.every((a) => a.written != null) && {
      warmWritten: sum("written"),
    }),
  };
  return {
    score: missing ? null : (100 * sum("cached")) / sum("input"),
    label: missing ? "unreported" : sum("cached") ? "reuse" : "zero reads",
    explanation:
      "Measured cached share of two warm inputs, including new suffixes. Missing usage is unknown.",
    metrics,
  };
}
