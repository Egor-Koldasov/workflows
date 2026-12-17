import { redactor } from "../src/redact.ts";
// JSONL is untrusted. Keep physical line numbers and scope joins to this run and session.
export type Row = Record<string, unknown> & {
  event: string;
  time: string;
  run: string;
};
export type RecordLine = { line: number; data: Row };
export type Item = {
  id: number;
  kind: "Voice" | "Backend" | "Tools" | "State";
  rows: RecordLine[];
  session: string;
  parent?: Item;
};
export type Run = {
  id: string;
  start: string;
  items: Item[];
  last: string;
  active?: Item;
  muted?: boolean;
  models: Map<string, string>;
  sessions: Set<string>;
  entries: number;
  starts: Map<string, Item>;
};
export const str = (v: unknown) => (typeof v === "string" ? v : "");
export const first = (item: Item) => item.rows[0].data;
export const find = (item: Item, event: string) =>
  item.rows.find((r) => r.data.event === event)?.data;

const sanitize = redactor();

export class Timeline {
  runs = new Map<string, Run>();
  private links = new Map<string, Item>();
  latest?: Run;
  lines = 0;
  skipped = 0;

  append(line: string) {
    this.lines++;
    if (!line.trim()) return;
    let data: Row;
    try {
      data = JSON.parse(line, sanitize);
      if (
        !str(data?.run) ||
        !str(data.event) ||
        !Number.isFinite(Date.parse(str(data.time)))
      )
        throw Error();
    } catch {
      this.skipped++;
      return;
    }
    const { run: id, event, time } = data;
    let run = this.runs.get(id);
    if (!run) {
      run = {
        id,
        start: time,
        last: time,
        items: [],
        starts: new Map(),
        models: new Map(),
        sessions: new Set(),
        entries: 0,
      };
      this.runs.set(id, run);
    }
    this.latest = run;
    run.last = time;
    run.entries++;
    if (typeof data.output_muted === "boolean") run.muted = data.output_muted;
    const session = str(data.session);
    if (session) run.sessions.add(session);
    const entry = { line: this.lines, data };
    const add = (kind: Item["kind"]) => {
      const item: Item = { id: this.lines, rows: [], kind, session };
      run.items.push(item);
      run.active = item;
      return item;
    };
    const linked = (kind: Item["kind"], key: string) => {
      if (!key) return add(kind);
      const name = JSON.stringify([id, session, kind, key]);
      let item = this.links.get(name);
      if (!item) {
        item = add(kind);
        this.links.set(name, item);
      }
      return item;
    };
    if (event === "transcript") {
      const prev = run.items.at(-1);
      const last = prev?.rows.at(-1)?.data;
      const same =
        prev?.kind === "Voice" &&
        prev.session === session &&
        last?.speaker === data.speaker &&
        last?.output_muted === data.output_muted &&
        typeof last?.end_ms === "number" &&
        typeof data.start_ms === "number" &&
        data.start_ms >= last.end_ms &&
        data.start_ms - last.end_ms < 1500;
      run.active = same ? prev : add("Voice");
      run.active.rows.push(entry);
    } else if (data.delegation || /^(backend|delegation|tool)\./.test(event)) {
      const task = linked("Backend", str(data.delegation));
      task.rows.push(entry);
      run.active = task;
      if (event.startsWith("tool.")) {
        const tool = linked("Tools", str(data.call));
        tool.parent = task;
        run.active = tool;
        tool.rows.push(entry);
      }
    } else {
      if (event === "live.started")
        run.models.set(
          session,
          [str(data.model), str(data.voice)].filter(Boolean).join(" · "),
        );
      const key = JSON.stringify([id, data.connection]);
      let item: Item;
      if (event === "live.connect" && typeof data.connection === "number") {
        item = add("State");
        this.links.set(key, item);
      } else if (event === "live.started") {
        item = this.links.get(key) ?? add("State");
        item.session = session;
        run.starts.set(session, item);
        run.active = item;
      } else if (event === "live.usage")
        item = run.starts.get(session) ?? add("State");
      else {
        // Keep passive acknowledgments and teardown in the timeline without
        // displacing the most recent conversation or request in the detail pane.
        const previous = run.active;
        item = add("State");
        if (
          previous &&
          [
            "live.accepted",
            "live.close",
            "live.closed",
            "live.disconnected",
          ].includes(event)
        )
          run.active = previous;
      }
      item.rows.push(entry);
    }
  }
}
