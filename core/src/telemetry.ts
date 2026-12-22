import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Agent } from "node:http";
import {
  trace,
  ROOT_CONTEXT,
  SpanStatusCode,
  type Context,
  type Attributes,
  type SpanContext,
} from "@opentelemetry/api";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from "@opentelemetry/sdk-logs";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

const sensitive =
  /(?:sec-websocket-(?:accept|key)|authorization|cookie|password|passwd|secret|api[-_]?key|private[-_]?key|signature|credential|mongodb_uri|(?:auth|access|refresh|connector|id)[-_]?token|^token$|[-_]token$)/i;
const omitted = "[REDACTED]";
export function safeText(value: string) {
  for (const [key, secret] of Object.entries(process.env)) {
    if (
      secret &&
      secret.length >= 6 &&
      /(?:TOKEN|KEY|SECRET|PASSWORD|MONGODB_URI)$/.test(key)
    )
      value = value.replaceAll(secret, omitted);
  }
  if (
    value.length > 8192 &&
    /^(?:data:image\/\w+;base64,)?[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    return value;
  return value
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi,
      omitted,
    )
    .replace(
      /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|redis):\/\/[^\s"'<>]+/gi,
      omitted,
    )
    .replace(/((?:https?|wss?):\/\/)[^/\s@]+:[^/\s@]*@/gi, "$1" + omitted + "@")
    .replace(
      /([?&](?:[\w-]*(?:token|signature|credential|api[_-]?key|password)|sig|key)=)[^&\s"'<>]*/gi,
      "$1" + omitted,
    )
    .replace(/\bBearer\s+[a-z0-9._~+\/=-]+/gi, omitted)
    .replace(/\bBasic\s+([a-z0-9+/]+={0,2})/gi, (match, encoded) =>
      Buffer.from(encoded, "base64").includes(58) ? omitted : match,
    )
    .replace(
      /\b(?:sk-[\w-]{12,}|github_pat_[\w-]+|gh[pousr]_[\w-]+|xox[baprs]-[\w-]+|lin_api_[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g,
      omitted,
    )
    .replace(
      /(\b[\w-]*(?:authorization|cookie|password|passwd|token|api[-_]?key|secret|signature|credential|private[-_]?key|secret_access_key)\b["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|\[REDACTED\]|[^\s,;}\]]+)/gi,
      "$1" + omitted,
    );
}
// Nested serialized tool arguments and SSE event JSON also pass through here.
export function clean<T>(value: T, telemetry = false): T {
  const visit = (v: unknown, level = 0): unknown => {
    if (typeof v === "string") {
      if (level < 5 && /^\s*[\[{]/.test(v)) {
        try {
          const parsed = JSON.parse(v),
            next = visit(parsed, level + 1);
          return JSON.stringify(next) === JSON.stringify(parsed)
            ? v
            : JSON.stringify(next);
        } catch {}
      }
      return safeText(v);
    }
    if (Array.isArray(v)) return v.map((x) => visit(x, level));
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => {
          const privateKey =
            sensitive.test(k) ||
            (telemetry &&
              /^(reasoningEncryptedContent|encrypted_content)$/.test(k));
          return [
            k,
            privateKey &&
            (typeof x === "string" || typeof x === "number" || Array.isArray(x))
              ? omitted
              : visit(x, level),
          ];
        }),
      );
    return v;
  };
  return visit(value) as T;
}
const scope = new AsyncLocalStorage<{ ctx: Context; fields: Attributes }>();
function exporters(service: string) {
  const resource = resourceFromAttributes({ "service.name": service });
  const config = {
    timeoutMillis: 1500,
    httpAgentOptions: async () => new Agent({ keepAlive: true }),
  };
  const batch = {
    scheduledDelayMillis: 250,
    maxQueueSize: 8192,
    maxExportBatchSize: 16,
    exportTimeoutMillis: 2000,
  };
  const url = "http://127.0.0.1:14318/v1/";
  const spans = new TracerProvider({
    resource,
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ ...config, url: url + "traces" }),
        ...batch,
      }),
    ],
  });
  const logs = new LoggerProvider({
    resource,
    processors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({ ...config, url: url + "logs" }),
        ...batch,
      }),
    ],
  });
  return {
    logger: logs.getLogger(service),
    tracer: spans.getTracer(service),
    shutdown: () => Promise.all([spans.shutdown(), logs.shutdown()]),
  };
}
let otel: ReturnType<typeof exporters> | undefined;
export function startTelemetry(service: string) {
  if (
    process.env.OTEL_SDK_DISABLED === "true" ||
    Object.keys(process.env).some((k) =>
      /^OTEL_EXPORTER_OTLP.*HEADERS$/.test(k),
    )
  )
    return;
  try {
    otel = exporters(service);
  } catch {
    console.error("Telemetry unavailable");
  }
}
export async function shutdown() {
  await otel?.shutdown().catch(() => {});
  otel = undefined;
}
export function link() {
  return trace.getSpanContext(scope.getStore()?.ctx ?? ROOT_CONTEXT);
}
export function event(
  name: string,
  body: string,
  data: unknown = {},
  fields: Attributes = {},
) {
  if (!otel) return;
  try {
    const active = scope.getStore();
    const payload = JSON.stringify(clean(data, true)) ?? "null";
    const id = randomUUID();
    const size = 48000;
    for (let i = 0; i < payload.length;) {
      let end = Math.min(payload.length, i + size);
      if (/[\uD800-\uDBFF]/.test(payload[end - 1])) end--;
      otel.logger.emit({
        context: active?.ctx,
        eventName: name,
        body,
        attributes: {
          ...active?.fields,
          ...clean(fields),
          "event.id": id,
          "payload.offset": i,
          "payload.length": payload.length,
          "payload.json": payload.slice(i, end),
        },
      });
      i = end;
    }
  } catch {
    console.error("Telemetry record omitted: serialization failed");
  }
}
export function begin(
  name: string,
  fields: Attributes = {},
  parent?: SpanContext,
) {
  const active = scope.getStore();
  const ctx = parent
    ? trace.setSpanContext(ROOT_CONTEXT, parent)
    : (active?.ctx ?? ROOT_CONTEXT);
  const attrs = clean({ ...active?.fields, ...fields });
  const span = otel?.tracer.startSpan(name, { attributes: attrs }, ctx);
  const bound = { ctx: span ? trace.setSpan(ctx, span) : ctx, fields: attrs };
  return {
    run: <T>(fn: () => T) => scope.run(bound, fn),
    end: (failed = false) => {
      if (failed) span?.setStatus({ code: SpanStatusCode.ERROR });
      span?.end();
    },
  };
}
export async function timed<T>(
  name: string,
  fields: Attributes,
  fn: () => Promise<T>,
  parent?: SpanContext,
) {
  const op = begin(name, fields, parent);
  return op.run(async () => {
    try {
      const result = await fn();
      op.end();
      return result;
    } catch (error) {
      event(name + ".failed", "Operation failed", {
        error: error instanceof Error ? error.message : "Unexpected failure",
      });
      op.end(true);
      throw error;
    }
  });
}
