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
export function rowsFor(d: Detail, batch?: Batch) {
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
    return {
      row: (right ?? left)!,
      left,
      right,
      delta: from != null && to != null ? to - from : null,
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
