import type {
  Batch,
  Detail,
  RunSummary,
  TrialSummary,
} from "../../server/src/evaluations.ts";

export const suites: Record<string, string> = {
  prefix: "Prefix",
  ranking: "Navigation",
  visibility: "Self-visibility",
};
export const variants: Record<string, string> = {
  current: "Current",
  general: "Generalized",
  baseline: "Baseline",
};
const names: Record<string, string> = {
  wire: "Stable prefix",
  cache: "Warm cache reuse",
  "thread-switch": "Switch threads",
  "misleading-success": "Misleading success",
  "already-done": "Already complete",
  keyboard: "Keyboard recovery",
  "uncertain-write": "Uncertain write",
  model: "Model identity",
  settings: "Settings labels",
  tools: "Enabled tools",
  devices: "Desktop access",
  call: "Previous tool call",
  "failed-tool": "Tool failure",
  "failed-turn": "Turn failure",
  project: "Project after compaction",
  archive: "Archived code",
};
export const title = (id: string) => names[id] ?? id;
export const runName = (r: RunSummary) =>
  r.suites.length > 1
    ? "All suites"
    : r.suites[0] === "prefix" && !r.live
      ? "Stable prefix"
      : (suites[r.suites[0]] ?? "Evaluation");
export const time = (t: string | null) =>
  t
    ? new Date(t).toLocaleTimeString(undefined, { hourCycle: "h23" })
    : "Unknown";
export const day = (t: string | null) =>
  t
    ? new Date(t).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "Date unavailable";
export const score = (value?: number | null) =>
  value == null ? "—" : String(+value.toFixed(2));
export function selectBatch(d: Detail, id: string | null) {
  if (id) return d.batches.find((b) => b.id === id);
  return (
    d.batches.find((b) => d.trials.every((t) => b.grades[t._id])) ??
    d.batches[0]
  );
}
export function rowsFor(
  d: {
    run: Pick<Detail["run"], "repeat" | "cases" | "version">;
    trials: TrialSummary[];
  },
  batch?: Batch,
) {
  const key = (
    t: Pick<TrialSummary, "suite" | "id" | "candidate" | "repeat">,
  ) => [t.suite, t.id, t.candidate, t.repeat].join("/");
  const samples = new Map(d.trials.map((t) => [key(t), t]));
  return Array.from({ length: d.run.repeat }, (_, n) =>
    d.run.cases.map((c) => {
      const repeat = n + 1,
        k = key({ ...c, repeat }),
        trial = samples.get(k);
      return {
        ...c,
        version: d.run.version,
        key: k,
        repeat,
        trial,
        grade: trial ? batch?.grades[trial._id] : undefined,
      };
    }),
  ).flat();
}
export type Row = ReturnType<typeof rowsFor>[number];
export function matchRows(current: Row[], previous: Row[]) {
  const a = new Map(current.map((r) => [r.key, r])),
    b = new Map(previous.map((r) => [r.key, r]));
  return [...new Set([...a.keys(), ...b.keys()])].map((key) => {
    const left = b.get(key),
      right = a.get(key);
    const from = left?.grade?.score,
      to = right?.grade?.score;
    const mismatch =
      left &&
      right &&
      (left.question !== right.question ||
      left.setup !== right.setup ||
      left.version !== right.version
        ? "Different case"
        : left.grade &&
            right.grade &&
            (!left.grade.source ||
              left.grade.source !== right.grade.source ||
              left.grade.version !== right.grade.version)
          ? "Different source"
          : undefined);
    return {
      mismatch,
      row: (right ?? left)!,
      left,
      right,
      delta: !mismatch && from != null && to != null ? to - from : null,
    };
  });
}

export function outcomes(rows: Row[]) {
  const samples = (kind: string) =>
    rows.filter((r) => r.id === kind && r.grade?.score != null);
  const wire = rows.filter((r) => r.id === "wire");
  const wireScored = wire.filter((r) => r.grade?.score != null).length;
  const wirePassed =
    wire.length > 0 && wire.every((r) => r.grade?.score === 100);
  const plannedRanks = new Set(
    rows.filter((r) => r.suite === "ranking").map((r) => r.id + "/" + r.repeat),
  ).size;
  const plannedCache = rows.filter((r) => r.id === "cache").length;
  const plannedVisible = rows.filter((r) => r.suite === "visibility").length;
  const cache = samples("cache").filter(
    (r) =>
      r.grade?.metrics?.warmCached != null && r.grade.metrics.warmInput > 0,
  );
  const warm = cache.reduce(
    (n, r) => n + (r.grade?.metrics?.warmInput ?? 0),
    0,
  );
  const cached = cache.reduce(
    (n, r) => n + (r.grade?.metrics?.warmCached ?? 0),
    0,
  );
  const visible = rows.filter(
    (r) => r.suite === "visibility" && r.grade?.score != null,
  );
  const ranked = rows.filter((r) => r.suite === "ranking");
  const matched = ranked.filter((r) =>
    Object.keys(variants).every((v) =>
      ranked.some(
        (t) =>
          t.id === r.id &&
          t.repeat === r.repeat &&
          t.candidate === v &&
          t.grade?.score != null,
      ),
    ),
  );
  const ranks = Object.keys(variants).map((v) => {
    const trials = matched.filter((r) => r.candidate === v);
    return {
      name: variants[v],
      n: trials.length,
      mean: trials.length
        ? trials.reduce((n, r) => n + r.grade!.score!, 0) / trials.length
        : null,
    };
  });
  return {
    wire,
    wirePassed,
    wireScored,
    plannedRanks,
    plannedVisible,
    plannedCache,
    cache,
    warm,
    cached,
    visible,
    correct: visible.filter((r) => r.grade?.label === "correct").length,
    ranks,
  };
}

export const catalog = [
  {
    id: "wire",
    name: "Stable prefix",
    description:
      "Checks serialized requests through tools, restarts and compaction.",
    cases: ["wire"],
  },
  {
    id: "cache",
    name: "Warm cache reuse",
    description:
      "Measures provider-reported reads on the two follow-up requests.",
    cases: ["cache"],
  },
  {
    id: "ranking",
    name: "Navigation ranking",
    description:
      "Compares three instructions on simulated navigation and recovery.",
    cases: [
      "thread-switch",
      "misleading-success",
      "already-done",
      "keyboard",
      "uncertain-write",
    ],
  },
  {
    id: "visibility",
    name: "Self-visibility",
    description:
      "Checks what the agent knows about its own state and capabilities.",
    cases: [
      "model",
      "settings",
      "tools",
      "devices",
      "call",
      "failed-tool",
      "failed-turn",
      "project",
      "archive",
    ],
  },
] as const;
export type Evaluation = (typeof catalog)[number];

export function evaluationHistory(
  runs: RunSummary[],
  evaluation: Evaluation,
  caseId?: string | null,
) {
  return runs.flatMap((run) => {
    const rows = rowsFor({ run, trials: run.trials }, run.batch).filter(
      (row) =>
        (row.suite === "prefix" ? row.id : row.suite) === evaluation.id &&
        (!caseId || caseId === row.id),
    );
    if (!rows.length) return [];
    return [{ run, rows, metrics: outcomes(rows) }];
  });
}
export type HistoryEntry = ReturnType<typeof evaluationHistory>[number];
export function measure(id: Evaluation["id"], entry: HistoryEntry) {
  const m = entry.metrics;
  switch (id) {
    case "wire":
      return {
        count: m.wireScored,
        planned: m.wire.length,
        value: m.wirePassed
          ? "Passed"
          : m.wireScored === m.wire.length
            ? "Failed"
            : "Incomplete",
        detail:
          m.wire.filter((r) => r.grade?.score === 100).length +
          " of " +
          m.wire.length +
          " passed",
      };
    case "cache":
      return {
        count: m.cache.length,
        planned: m.plannedCache,
        value: m.warm ? score((m.cached * 100) / m.warm) + "%" : "—",
        detail: m.warm
          ? m.cached.toLocaleString() +
            " / " +
            m.warm.toLocaleString() +
            " tokens"
          : "No measured usage",
      };
    case "ranking": {
      const ranks = m.ranks
        .slice()
        .sort((a, b) => (b.mean ?? 0) - (a.mean ?? 0));
      return {
        count: ranks[0].n,
        planned: m.plannedRanks,
        value: ranks[0].n
          ? ranks.map((v) => v.name + "\u00a0" + score(v.mean)).join(" · ")
          : "—",
        detail:
          ranks[0].n +
          " / " +
          m.plannedRanks +
          (m.plannedRanks === 1 ? " matched set" : " matched sets"),
      };
    }
    case "visibility":
      return {
        count: m.visible.length,
        planned: m.plannedVisible,
        value: m.visible.length ? m.correct + " / " + m.visible.length : "—",
        detail:
          "Correct · " +
          m.visible.filter((r) => r.grade?.label === "uncertain").length +
          " uncertain",
      };
  }
}
