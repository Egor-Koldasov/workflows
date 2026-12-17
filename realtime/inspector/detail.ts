import { requests, selectedStep, limitation } from "./steps.ts";
import { first, find, str, type Row, type Item, type Run } from "./model.ts";

// Only the recorded model input can provide the full user and tool messages.
type Fields = Record<string, unknown>;
function object(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}
function decode(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// All trace-derived HTML passes through esc, including JSON keys and strings.
export const esc = (v: unknown) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const clock = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
export const time = (s: string) => clock.format(new Date(s));
const paths = {
  mic: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 10v2a7 7 0 0 0 14 0v-2m-7 9v3",
  voice: "M2 10v4m5-9v14m5-17v20m5-15v10m5-7v4",
  backend:
    "M4 4h16v16H4zM8 8h8v8H8zM8 1v3m8-3v3m-8 16v3m8-3v3M1 8h3m-3 8h3m16-8h3m-3 8h3",
  tool: "m4 6 6 6-6 6m9 0h7",
  state: "M3 6h7m4 0h7M3 18h12m4 0h2M3 12h2m4 0h12M10 4v4m-5 2v4m10 2v4",
  folder: "M3 18V5h7l3 3h8v3M3 19h16l3-8H6Z",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2",
  refresh: "M20 10a8 8 0 1 0-1 7M20 4v6h-6",
  copy: "M8 8h12v13H8zM4 16H3V3h12v1",
  arrow: "m6 10 6 6 6-6",
  latest: "M12 3v13m-5-5 5 5 5-5M4 21h16",
  json: "M9 3H7v6l-3 3 3 3v6h2M15 3h2v6l3 3-3 3v6h-2",
  lines: "M4 5h16M4 12h16M4 19h10",
  pause: "M8 5v14M16 5v14",
  play: "M6 4v16l14-8Z",
  mute: "M3 9h4l5-4v14l-5-4H3zM16 9l6 6m0-6-6 6",
  volume: "M3 9h4l5-4v14l-5-4H3zM16 9q3 3 0 6m3-9q6 6 0 12",
  alert: "M12 4 2 21h20ZM12 10v4m0 3v.2",
};
export function icon(key: keyof typeof paths) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[key]}"/></svg>`;
}

export function describe(item: Item) {
  const r = first(item);
  let title: string, short: string, glyph: keyof typeof paths;
  const issue = item.rows.some(
    ({ data: d }) =>
      d.event.endsWith(".error") || d.error || d.status === "failed",
  );
  if (item.kind === "Voice") {
    const user = r.speaker === "user";
    glyph = user ? "mic" : "voice";
    title = user ? "User" : "GPT Live";
    short = item.rows
      .map(({ data }) => str(data.text))
      .join("")
      .trim();
  } else if (item.kind === "Backend") {
    glyph = "backend";
    const req = find(item, "backend.request");
    title =
      r.event === "delegation.skipped"
        ? "Skipped delegation"
        : str(req?.model) || "Delegation";
    short =
      str(find(item, "backend.input")?.latest_user_speech) ||
      str(find(item, "backend.final")?.content) ||
      r.event;
  } else if (item.kind === "Tools") {
    glyph = "tool";
    title = str(r.name) || "Tool";
    short = JSON.stringify(r.arguments ?? r.result ?? r);
  } else {
    glyph = "state";
    const labels = new Map([
      ["live.started", "Session started"],
      ["live.closed", "Session closed"],
      ["live.close", "Closing session"],
      ["live.accepted", "Live accepted update"],
      ["live.connect", "Connecting"],
      ["live.disconnected", "Disconnected"],
      ["output.muted", r.muted ? "Output muted" : "Output unmuted"],
    ]);
    title = find(item, "live.started")
      ? "Live session"
      : (labels.get(r.event) ?? r.event);
    short =
      [r.model, r.voice, r.reason, r.code, r.type]
        .filter((v) => v != null)
        .join(" · ") || r.event;
  }
  if (issue) glyph = "alert";
  const badge = `<span class="symbol ${glyph}">${icon(glyph)}</span>`;
  return { title, short, badge };
}
const pretty = (v: unknown) => JSON.stringify(v, null, 2);
export function code(v: unknown) {
  const json = pretty(v);
  return (
    '<pre class="code">' +
    json.replace(
      /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[^"\dtnf-]+|./g,
      (word, i) => {
        const cls = word.startsWith('"')
          ? json[i + word.length] === ":"
            ? "key"
            : "value"
          : /^(true|false|null|-?\d)/.test(word)
            ? "num"
            : "";
        return cls ? `<span class="${cls}">${esc(word)}</span>` : esc(word);
      },
    ) +
    "</pre>"
  );
}
const block = (title: string, body: string) =>
  `<section class="block"><h3>${esc(title)}</h3>${body}</section>`;
const note = (text: string) => `<p class="note">${esc(text)}</p>`;
const say = (text: unknown) => `<div class="say">${esc(text)}</div>`;
const fold = (title: string, content: string) =>
  `<details><summary>${esc(title)}</summary>${content}</details>`;
const meta = (values: [string, unknown][]) =>
  "<dl>" +
  values
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`)
    .join("") +
  "</dl>";
const ms = (v: unknown) =>
  typeof v === "number" ? v.toLocaleString() + " ms" : "";
const source = (item: Item) => item.rows.map((r) => r.data);
export const raw = (item: Item) =>
  item.rows.length === 1 ? first(item) : source(item);
function context(value: unknown) {
  if (!Array.isArray(value)) return note("Context unavailable or redacted.");
  const groups: { role: string; text: string; start: number }[] = [];
  for (const part of value) {
    if (!Array.isArray(part)) continue;
    const [start, role, text] = part,
      prev = groups.at(-1);
    if (prev && prev.role === role) prev.text += str(text);
    else groups.push({ role: str(role), text: str(text), start });
  }
  if (!groups.length) return note("No earlier transcript fragments sent.");
  return groups
    .map(
      (g) =>
        `<div class="fragment"><b>${esc(g.role)}</b><small>${ms(g.start)}</small>${say(g.text)}</div>`,
    )
    .join("");
}
function toolOutput(r?: Row) {
  if (!r) return note("No result recorded yet.");
  if (r.suppressed) return note("Output suppressed.");
  if (r.result && typeof r.result === "object") {
    const result = r.result as Record<string, unknown>;
    return (
      meta([
        ["Exit", result.code],
        ["Signal", result.signal],
        ["Time", ms(r.elapsed_ms)],
      ]) +
      ["stdout", "stderr", "error"]
        .filter((k) => result[k])
        .map((k) => block(k, say(result[k])))
        .join("")
    );
  }
  if (r.loaded !== undefined)
    return note(
      r.loaded
        ? "Skill loaded. Check the next model input for the guide, if recorded."
        : "Skill unavailable.",
    );
  return meta([
    ["Muted", r.muted],
    ["Voice", r.voice],
    ["Bytes", r.bytes],
    ["Duration", ms(r.elapsed_ms)],
  ]);
}
function exchange(rows: Row[]) {
  return rows
    .filter((r) => r.event === "tool.call")
    .map((call) => {
      const result = rows.find(
        (r) => r.event === "tool.result" && r.call === call.call,
      );
      return `<div class="call"><b>${icon("tool")}${esc(call.name)}</b>${code(call.arguments ?? {})}${toolOutput(result)}</div>`;
    })
    .join("");
}

export function payload(item: Item, index: number) {
  const step = selectedStep(item, index);
  return step ? { scope: limitation(step.request.body), ...step } : raw(item);
}
function userMessage(input: Fields) {
  return (
    say(input.latest_user_speech) +
    fold(
      "User message context",
      context(input.context) +
        block(
          "Previous result",
          input.previous_result
            ? say(input.previous_result)
            : note("No previous result."),
        ) +
        meta([
          ["Suppressed", input.previous_result_suppressed],
          ["Output muted", input.output_muted],
        ]),
    )
  );
}
function content(value: unknown) {
  const data = decode(value);
  return typeof data === "string" ? say(data) : code(data ?? null);
}
function message(value: unknown) {
  const part = object(value);
  if (!part || part.omitted)
    return note(str(part?.type) + " item omitted from trace.");
  if (part.role === "user") {
    const data = object(decode(part.content));
    return data && "latest_user_speech" in data
      ? userMessage(data)
      : content(part.content);
  }
  if (part.type === "function_call_output")
    return fold("Tool result · " + str(part.call_id), content(part.output));
  if (part.type === "function_call")
    return (
      '<div class="call"><b>' +
      icon("tool") +
      esc(part.name) +
      "</b>" +
      content(part.arguments) +
      "</div>"
    );
  if (part.type === "message" && Array.isArray(part.content))
    return part.content
      .map((v) => {
        const t = object(v);
        return t?.text || t?.refusal ? say(t.text ?? t.refusal) : code(v);
      })
      .join("");
  return code(part);
}
function backend(item: Item, index: number) {
  const step = selectedStep(item, index);
  const input = find(item, "backend.input");
  if (!step && first(item).event === "delegation.skipped")
    return (
      note(
        "The CLI skipped this delegation. No backend request was recorded.",
      ) + code(raw(item))
    );
  if (!step)
    return (
      (input ? block("Delegated message", userMessage(input)) : "") +
      note("No backend request recorded.") +
      code(raw(item))
    );
  const {
    response,
    prior_step_records: prior,
    tools,
    final,
    error,
    live_update: update,
  } = step;
  const request = object(step.request.body);
  const status = error ? "Error" : (response?.status ?? "No response recorded");
  const usage = object(response?.usage);
  const metrics = meta([
    ["Status", status],
    ["Time", ms(response?.elapsed_ms ?? error?.elapsed_ms)],
    ["Input tokens", usage?.input_tokens],
    ["Output tokens", usage?.output_tokens],
  ]);
  let body = "";
  let configuration = "";
  if (request) {
    const { input: items, instructions, tools: schemas, ...settings } = request;
    const messages = Array.isArray(items)
      ? items
          .map((v) => {
            const part = object(v);
            return part?.type === "function_call"
              ? fold("Prior call · " + str(part.name), message(v))
              : message(v);
          })
          .join("")
      : note("Input items unavailable.");
    body = block("Model input", messages);
    configuration = fold(
      "Instructions, tool schemas and settings",
      (instructions ? block("Instructions", say(instructions)) : "") +
        (schemas ? block("Tool schemas", code(schemas)) : "") +
        block("Settings", code(settings)),
    );
  } else {
    body =
      note(limitation(undefined)) +
      block(
        "Recorded user input",
        input ? userMessage(input) : note("No user input recorded."),
      );
    if (prior?.length) {
      const messages = prior
        .filter((r) => r.event === "backend.response" && r.text)
        .map((r) => say(r.text))
        .join("");
      body += block("Prior steps · inferred input", messages + exchange(prior));
    }
  }
  const items = Array.isArray(response?.output) ? response.output : [];
  const returned = items
    .filter((v) => !object(v)?.omitted)
    .map(message)
    .join("");
  const omitted = items
    .filter((v) => object(v)?.omitted)
    .map(message)
    .join("");
  const output =
    (returned || (response?.text ? say(response.text) : "")) +
    omitted +
    (error ? code(error) : "") +
    (response?.error ? code(response.error) : "") +
    (response?.incomplete_details ? code(response.incomplete_details) : "");
  body += block(
    "Model output",
    output ||
      note(
        response
          ? "No output text or tool call recorded."
          : "No response recorded.",
      ),
  );
  if (tools.length) body += block("Local execution", exchange(tools));
  if (final && final.content !== response?.text)
    body += block("CLI result", say(final.content));
  if (update)
    body += fold(
      "Update sent to Live",
      meta([["Event", update.type]]) + say(update.content),
    );
  body += configuration;
  if (usage) body += fold("Token usage", code(usage));
  const events = item.rows.filter((r) => r.data.event === "live.update");
  if (events.length > 1)
    body += fold(
      "All Live updates in this delegation",
      code(events.map((r) => r.data)),
    );
  return metrics + body + (request ? note(limitation(request)) : "");
}
function liveSession(item: Item) {
  const start = find(item, "live.started");
  const config = object(object(first(item).request)?.session);
  let body = "";
  if (config) {
    const { instructions, input, ...settings } = config;
    body = block("Session instructions", say(instructions));
    if (input) body += block("Initial input", code(input));
    body += fold("Session settings", code(settings));
  } else
    body = note("The original start request is unavailable in this trace.");
  if (start)
    body += fold("Confirmed session", code(start.configuration ?? start));
  const usage = source(item).filter((r) => r.event === "live.usage");
  if (usage.length) body += fold("Usage updates", code(usage));
  return (
    body +
    note(
      "Live receives streaming audio. The timeline shows grouped transcripts and non-audio events. Playback and raw audio are unavailable.",
    )
  );
}
export function detail(item: Item, run: Run, json: boolean, index: number) {
  const r = first(item),
    { title, short, badge } = describe(item);
  const number = item.rows.length;
  const kicker = `<div class="kicker">${esc(item.kind)} / ${time(r.time)} · Line ${item.id}${number > 1 ? " · " + number + " records" : ""}</div>`;
  const steps = requests(item);
  const active = index < 0 ? steps.length - 1 : index;
  const tabs = steps.length
    ? `<nav class="steps">${steps.map((s, i) => `<button data-step="${i}" aria-pressed="${i === active}">Step ${esc(s.request.step ?? i + 1)}</button>`).join("")}</nav>`
    : "";
  const heading =
    kicker + `<div class="title">${badge}<h1>${esc(title)}</h1>${tabs}</div>`;
  if (json)
    return (
      heading +
      code(payload(item, index)) +
      (steps.length
        ? fold(
            "All delegation records",
            '<pre class="code">' + esc(pretty(raw(item))) + "</pre>",
          )
        : "")
    );
  let body = "";
  if (item.kind === "Backend") body = backend(item, index);
  else if (item.kind === "Tools") {
    const result = find(item, "tool.result");
    const parent = item.parent;
    if (parent)
      body += `<button class="link" data-parent="${parent.id}">← View delegation · line ${parent.id}</button>`;
    body +=
      block(
        "Arguments",
        r.arguments ? code(r.arguments) : note("No arguments recorded."),
      ) + block("Result", toolOutput(result));
  } else if (item.kind === "Voice") {
    body = block(
      r.speaker === "user" ? "Input transcript" : "Generated transcript",
      say(short),
    );
    body += meta([
      ["Start", ms(r.start_ms)],
      ["End", ms(item.rows.at(-1)?.data.end_ms)],
    ]);
    body += note(
      r.speaker === "user"
        ? "Speech fragments have no delegation ID. Check the timeline for a backend request with matching user input."
        : r.output_muted === true
          ? "Output was muted. Generated text does not indicate playback."
          : "The trace records generated speech. Playback is unverified.",
    );
    const session = run.starts.get(item.session);
    if (session)
      body +=
        '<button class="link" data-session>View session input · line ' +
        session.id +
        "</button>";
  } else if (r.event === "live.connect" || r.event === "live.started")
    body = liveSession(item);
  else body = block("Event data", code(r));
  const muted = steps[active]?.request.output_muted ?? r.output_muted;
  const status = meta([
    ["Session", run.models.get(item.session)],
    [
      "Output at event",
      muted === true ? "Muted" : muted === false ? "Enabled" : "Unrecorded",
    ],
  ]);
  return (
    heading +
    status +
    body +
    fold(
      "Identifiers",
      meta([
        ["Run", run.id],
        ["Session", item.session],
        ["Delegation", r.delegation],
        ["Call", r.call],
        ["Timestamp", r.time],
      ]),
    )
  );
}
