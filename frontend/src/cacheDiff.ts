export type Item = Record<string, unknown>;
export type RequestBody = { input: Item[] } & Item;
export type Pair = { left?: Item; right?: Item; equal: boolean; index: number };
export const json = (x: unknown) => JSON.stringify(x, null, 2);

// Compare the recorded JSON in its original key order, including whitespace
// inside argument strings. Never normalize messages or drop opaque markers.
export function difference(a: unknown, b: unknown, path: string): string {
  if (typeof a === "string" && typeof b === "string") {
    let n = 0,
      position = 1;
    for (const c of a) {
      if (!b.startsWith(c, n)) break;
      n += c.length;
      position++;
    }
    return path + " · character " + position;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const left = Object.keys(a),
      right = Object.keys(b);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const key = left[i] ?? right[i];
      const next = path + (Array.isArray(a) ? "[" + key + "]" : "." + key);
      if (left[i] !== right[i]) return next;
      const x = (a as Item)[key],
        y = (b as Item)[key];
      if (JSON.stringify(x) !== JSON.stringify(y))
        return difference(x, y, next);
    }
  }
  return path;
}
export function compare(left: RequestBody, right: RequestBody) {
  const { input: a, ...optionsA } = left,
    { input: b, ...optionsB } = right;
  const rows: Pair[] = Array.from(
    { length: Math.max(a.length, b.length) },
    (_, index) => ({
      index,
      left: a[index],
      right: b[index],
      equal: JSON.stringify(a[index]) === JSON.stringify(b[index]),
    }),
  );
  const first = rows.find((r) => !r.equal);
  const prefix = first?.index ?? rows.length;
  const changedSettings = JSON.stringify(optionsA) !== JSON.stringify(optionsB);
  const path = first
    ? difference(first.left, first.right, "input[" + prefix + "]")
    : "";
  const state = !first
    ? "Identical input"
    : !first.left
      ? "Appended input"
      : !first.right
        ? "Shorter input"
        : "Input changed";
  return {
    rows,
    prefix,
    path,
    state,
    settings: {
      index: -1,
      left: optionsA,
      right: optionsB,
      equal: !changedSettings,
    },
  };
}
export function title(item: Item) {
  if (item.type === "function_call") return "Call · " + String(item.name);
  if (item.type === "function_call_output") return "Tool result";
  if (item.type === "additional_tools") return "Tool definitions";
  if (item.type === "reasoning") return "Reasoning";
  const name = String(item.role ?? item.type ?? "Item");
  return name[0]?.toUpperCase() + name.slice(1);
}
export function snippet(item: Item) {
  const v = item.content ?? item.output ?? item.arguments ?? item.tools ?? item;
  if (Array.isArray(v) && v[0]?.text) return String(v[0].text).slice(0, 160);
  return (typeof v === "string" ? v : JSON.stringify(v)).slice(0, 160);
}

// Keep the first change in view even when it is deep in a very large item.
export function highlight(a: string, b: string) {
  let start = 0,
    end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  if (/[\uD800-\uDBFF]/.test(a[start - 1])) start--;
  while (
    end < Math.min(a.length, b.length) - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  if (end && /[\uDC00-\uDFFF]/.test(a[a.length - end])) end--;
  return { start, end };
}
export function ratio(a: { input: number | null; cached: number | null }) {
  if (!a.input || a.cached == null || a.cached > a.input) return null;
  return (a.cached / a.input) * 100;
}

// Refresh may shift a pinned request off the end of the loaded pages.
export function selection<T extends { id: string }>(
  attempts: T[],
  chosen: string,
  compareId: string,
) {
  const index = chosen ? attempts.findIndex((a) => a.id === chosen) : 0;
  const current = attempts[index];
  const base = compareId
    ? attempts.find((a) => a.id === compareId)
    : current
      ? attempts[index + 1]
      : undefined;
  const missing = !!((chosen && !current) || (compareId && !base));
  return {
    current,
    base,
    missing,
    needsOlder: missing || !!(current && !base),
  };
}
