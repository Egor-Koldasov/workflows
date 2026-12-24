import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { openai, streamEvents, type Generate } from "../../core/src/model.ts";
import { clean, link } from "../../core/src/telemetry.ts";
import type { Attempt } from "./types.ts";

// Capture the actual SDK request and the terminal SSE usage before the SDK
// fills absent cache fields with zero. Never store transport headers.
export function usage(events: unknown[]): Partial<Attempt> {
  const terminal = events.findLast((e: any) =>
    ["response.completed", "response.failed", "response.incomplete"].includes(
      e?.type,
    ),
  ) as any;
  const u = terminal?.response?.usage;
  const d = u?.input_tokens_details;
  const values = {
    input: u?.input_tokens,
    output: u?.output_tokens,
    cached: d?.cached_tokens,
    written: d?.cache_write_tokens,
  };
  return {
    outcome: terminal?.type,
    ...Object.fromEntries(
      Object.entries(values).filter(
        ([, n]) => Number.isSafeInteger(n) && n >= 0,
      ),
    ),
  };
}
export type Reply =
  { text: string } | { name: string; args: unknown; namespace?: string };
export function fixtureResponse(reply: Reply, step: number, total = 300) {
  const item =
    "name" in reply
      ? {
          type: "function_call",
          id: "fc_" + step,
          call_id: "call_" + step,
          name: reply.name,
          namespace: reply.namespace,
          arguments: JSON.stringify(reply.args),
          status: "completed",
        }
      : null;
  const events = item
    ? [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, arguments: "", status: "in_progress" },
        },
        { type: "response.output_item.done", output_index: 0, item },
      ]
    : [
        {
          type: "response.output_text.delta",
          item_id: "msg_" + step,
          output_index: 0,
          content_index: 0,
          delta: "text" in reply ? reply.text : "",
        },
      ];
  return new Response(
    [
      ...events,
      {
        type: "response.completed",
        response: {
          id: "resp_" + step,
          status: "completed",
          usage: {
            input_tokens: total,
            output_tokens: 5,
            total_tokens: total + 5,
          },
        },
      },
    ]
      .map((e) => "data: " + JSON.stringify(e) + "\n\n")
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function fingerprint(request: Attempt["request"], n: number) {
  const { input, ...settings } = request;
  return {
    input: digest(input),
    prior: digest(input.slice(0, n)),
    settings: digest(settings),
  };
}

export function provider(
  attempts: Attempt[],
  signal: AbortSignal,
  limit: number,
  fake?: (step: number) => Response,
): Generate {
  let steps = 0;
  return async (req) => {
    if (++steps > limit) throw Error("step limit");
    let retry = 0;
    const pending: Promise<void>[] = [];
    // The running API owns refresh. Re-read its access token between requests,
    // never race it for the single-use refresh grant.
    const token = () =>
      fake
        ? "fixture"
        : parseEnv(
            readFileSync(new URL("../../.env", import.meta.url), "utf8"),
          ).ACCESS_TOKEN?.trim() || "";
    const model = openai(token, async (url, init) => {
      if (retry >= 2) throw Error("retry limit");
      const started = Date.now();
      const span = link();
      const raw = JSON.parse(String(init?.body));
      const wire = fingerprint(raw, attempts.at(-1)?.request.input.length ?? 0);
      const a: Attempt = {
        wire,
        step: steps,
        retry: retry++,
        purpose: req.purpose,
        ms: 0,
        trace: span?.traceId,
        span: span?.spanId,
        request: clean(raw, true),
      };
      attempts.push(a);
      try {
        const response = fake ? fake(steps) : await fetch(url, init);
        a.http = response.status;
        if (response.ok)
          pending.push(
            response
              .clone()
              .text()
              .then((s) => {
                Object.assign(a, usage(streamEvents(s)));
              })
              .catch(() => {
                a.error = "incomplete stream";
              }),
          );
        else a.error = "HTTP " + response.status;
        return response;
      } catch (e) {
        a.error = signal.aborted ? "timeout" : "transport failed";
        throw e;
      } finally {
        a.ms = Date.now() - started;
      }
    });
    const started = Date.now();
    try {
      if (!token()) throw Error("Missing Workflows access");
      const result = await model({
        ...req,
        signal: AbortSignal.any([req.signal, signal]),
      });
      const a = attempts.at(-1);
      if (a)
        a.response = clean(
          { parts: result.parts, finish: result.finish },
          true,
        );
      return result;
    } finally {
      await Promise.all(pending);
      const a = attempts.at(-1);
      if (a?.step === steps) a.ms = Date.now() - started;
    }
  };
}
