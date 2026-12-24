import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";
import { timed } from "../../core/src/telemetry.ts";

// Keep the reader credential inside Homelab's read-only SQL helper. Never
// accept SQL, paths or connection settings from an inspector request.
const helper = resolve(
  import.meta.dirname,
  import.meta.dirname.endsWith("/server/dist/server/src")
    ? "../../../../../"
    : "../../../",
  "infra/telemetry/query.sh",
);
function read(sql: string): Promise<string> {
  return new Promise((resolveQuery, reject) => {
    const child = execFile(
      helper,
      { timeout: 15000, maxBuffer: 48 * 1024 * 1024 },
      (err, text) =>
        err ? reject(Error("Trace reader unavailable")) : resolveQuery(text),
    );
    child.stdin?.on("error", () => reject(Error("Trace reader disconnected")));
    child.stdin?.end(sql);
  });
}

const uuid = z.uuid().regex(/^[0-9a-f-]+$/);
const params = z
  .object({
    before: z
      .string()
      .regex(/^\d{19}_[0-9a-f-]{36}$/)
      .optional(),
    attempt: uuid.optional(),
    user: z.string().optional(),
  })
  .strict();
const pageSize = 24;
const source = (owner: string) => `
  FROM default.otel_logs
  WHERE ServiceName = 'workflows-api'
    AND EventName IN ('workflows.model.input','workflows.model.output')
    AND LogAttributes['workflows.user'] = unhex('${Buffer.from(owner).toString("hex")}')
    AND notEmpty(LogAttributes['workflows.attempt'])`;

// Each attempt owns separate input/output events. Assemble complete UTF-16
// chunks in ClickHouse so the browser only downloads the two selected inputs.
function query(owner: string, before?: string, attempt?: string) {
  const filter = source(owner);
  return `WITH page AS (
    SELECT LogAttributes['workflows.attempt'] AS id,
      concat(toString(toUnixTimestamp64Nano(min(Timestamp))), '_', id) AS cursor
    ${filter}
    ${attempt ? "AND LogAttributes['workflows.attempt'] = '" + attempt + "'" : ""}
    GROUP BY id
    ${before ? "HAVING cursor < '" + before + "'" : ""}
    ORDER BY cursor DESC LIMIT ${attempt ? 1 : pageSize + 1}
  ), chunks AS (
    SELECT LogAttributes['workflows.attempt'] AS id,
      any(TraceId) AS trace, any(LogAttributes['workflows.turn']) AS turn,
      any(LogAttributes['workflows.purpose']) AS purpose, any(LogAttributes['gen_ai.request.model']) AS model,
      EventName AS kind, LogAttributes['event.id'] AS event,
      min(Timestamp) AS started,
      groupUniqArray(toInt64OrNull(LogAttributes['payload.length'])) AS declared,
      arraySort(p->p.1,groupArray((toInt64OrDefault(LogAttributes['payload.offset'],toInt64(-1)), LogAttributes['payload.json']))) AS parts,
      arrayCumSum(p->toInt64(length(convertCharset(p.2,'UTF-8','UTF-16LE'))/2),parts) AS ends,
      arrayStringConcat(arrayMap(p->p.2,parts)) AS body,
      if(declared=[arrayElement(ends,-1)] AND arrayMap(p->p.1,parts)=arrayPushFront(arrayPopBack(ends),toInt64(0)) AND isValidJSON(body), body, '') AS payload
    ${filter} AND LogAttributes['workflows.attempt'] IN (SELECT id FROM page)
    ${attempt ? "AND EventName='workflows.model.input'" : ""}
    GROUP BY id,kind,event
  ), attempts AS (
    SELECT id, any(trace) AS traceId, any(turn) AS turnId, any(purpose) AS purposeName, any(model) AS modelName,
      toString(toUnixTimestamp64Nano(min(started))) AS ns,
      if(countIf(kind='workflows.model.input')=1,anyIf(payload,kind='workflows.model.input'),'') AS req,
      if(countIf(kind='workflows.model.output')=1,anyIf(payload,kind='workflows.model.output'),'') AS res,
      countIf(kind='workflows.model.output') AS outputs
    FROM chunks GROUP BY id
  )
  ${
    attempt
      ? "SELECT req FROM attempts"
      : `, JSONExtractArrayRaw(req,'input') AS items,
      arrayLast(e->JSONExtractString(e,'type') IN ('response.completed','response.incomplete','response.failed'), JSONExtractArrayRaw(res,'body')) AS terminal
    SELECT id,traceId,turnId,purposeName,modelName,concat(ns,'_',id) AS cursor,req!='' AS hasInput,
    arrayLast(m->JSONExtractString(m,'role')='user',items) AS lastUser,
    if(JSONExtractString(items[-1],'type')='function_call_output',
      JSONExtractString(arrayLast(m->JSONExtractString(m,'type')='function_call',items),'name'),'') AS afterTool,
    JSONExtractInt(res,'status') AS status, outputs>0 AND res='' AS incomplete,
    JSONExtractString(terminal,'type') AS outcome, JSONExtractRaw(terminal, 'response','usage') AS usage
    FROM attempts ORDER BY cursor DESC`
  }
    SETTINGS max_execution_time=12, max_threads=3
    FORMAT JSONEachRow`;
}

function preview(json: string) {
  const content = json && JSON.parse(json).content;
  if (typeof content === "string") return content.slice(0, 160);
  return Array.isArray(content)
    ? content
        .map((p) => (typeof p?.text === "string" ? p.text : ""))
        .join(" ")
        .slice(0, 160)
    : "";
}
function tokens(n: unknown) {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}
export function summary(row: Record<string, string | number>) {
  const usage = row.usage ? JSON.parse(String(row.usage)) : null;
  const input = tokens(usage?.input_tokens);
  const cached = tokens(usage?.input_tokens_details?.cached_tokens);
  return {
    id: String(row.id),
    trace: String(row.traceId),
    turn: String(row.turnId),
    afterTool: String(row.afterTool ?? ""),
    purpose: String(row.purposeName),
    model: String(row.modelName),
    cursor: String(row.cursor),
    time: Number(String(row.cursor).slice(0, 13)),
    preview: preview(String(row.lastUser)),
    hasInput: !!Number(row.hasInput),
    status: Number(row.status),
    outcome: String(row.outcome ?? ""),
    incomplete: !!Number(row.incomplete),
    input,
    cached,
  };
}
export type Attempt = ReturnType<typeof summary>;

export async function cacheTraces(owner: string, raw: unknown, reader = read) {
  const { before, attempt } = params.parse(raw);
  return timed(
    "workflows.cache.inspect",
    {
      "workflows.user": owner,
      "workflows.cache.view": attempt ? "input" : "list",
    },
    async () => {
      try {
        const text = await reader(query(owner, before, attempt));
        const rows = text.trim()
          ? text
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line))
          : [];
        if (attempt) {
          const request = rows[0]?.req ? JSON.parse(rows[0].req) : null;
          if (
            !Array.isArray(request?.input) ||
            !request.input.every(
              (item: unknown) => item && typeof item === "object",
            )
          )
            return { request: null };
          return { request };
        }
        const entries = rows.slice(0, pageSize).map(summary);
        return {
          entries,
          next: rows.length > pageSize ? entries.at(-1)?.cursor : null,
        };
      } catch {
        throw Object.assign(Error("Cannot read Homelab traces"), {
          statusCode: 503,
        });
      }
    },
  );
}
