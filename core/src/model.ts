import { createOpenAI } from "@ai-sdk/openai";
import { wrapLanguageModel } from "ai";
import type {
  LanguageModelV4Prompt as Prompt,
  LanguageModelV4FunctionTool as Tool,
  LanguageModelV4ToolCallPart as Call,
  LanguageModelV4Usage as Usage,
} from "@ai-sdk/provider";
import { randomUUID } from "node:crypto";
import { begin, clean, event, timed } from "./telemetry.ts";

export type { Prompt, Tool, Call, Usage };
export type Message = Prompt[number];
export const modelName = "gpt-6.3-astra";
type Parts = Extract<Message, { role: "assistant" }>["content"];
export type Generation = {
  parts: Parts;
  text: string;
  calls: Call[];
  usage: Usage;
  finish: string;
};
export type Generate = (args: {
  prompt: Prompt;
  tools: Tool[];
  signal: AbortSignal;
  purpose: "answer" | "summary";
  sessionId?: string;
  delta?: (chunk: string) => void;
  maxOutputTokens?: number;
}) => Promise<Generation>;
// A refusal before any output can safely leave input pending for a later step.
export class AccessProblem extends Error {
  constructor(
    message: string,
    readonly pause = false,
  ) {
    super(message);
  }
}

// Redact across SSE boundaries. Retain exact deltas when safe, otherwise
// retain the cleaned joined text once and mark the affected fragments.
export function streamEvents(raw: string) {
  const groups = new Map<string, { delta: string }[]>();
  const events = raw.split(/\r?\n/).map((line) => {
    const value = line.startsWith("data:") ? line.slice(5).trimStart() : line;
    try {
      const part = JSON.parse(value);
      if (typeof part?.delta === "string") {
        const key = JSON.stringify([
          part.type,
          part.item_id,
          part.output_index,
          part.content_index,
        ]);
        const list = groups.get(key) ?? [];
        list.push(part);
        groups.set(key, list);
      }
      return part;
    } catch {
      return !value || value === "[DONE]"
        ? value
        : "[Incomplete or non-JSON event omitted]";
    }
  });
  for (const list of groups.values()) {
    const text = list.map((p) => p.delta).join("");
    const safe = clean(text);
    if (safe !== text)
      list.forEach((p, i) => (p.delta = i ? "[Joined for redaction]" : safe));
  }
  return clean(events);
}

function http(transport: typeof fetch): typeof fetch {
  return async (url, init) => {
    if (String(url) !== "https://api.openai.com/v1/responses")
      throw Error("Unexpected OpenAI endpoint");
    const op = begin("homelab.http.client.request", {
      "url.path": "/v1/responses",
      "http.request.method": "POST",
    });
    const start = Date.now();
    const request = JSON.parse(String(init?.body));
    const headers = Object.fromEntries(new Headers(init?.headers));
    const details = clean({
      url: String(url),
      method: init?.method,
      headers,
      body: request,
    });
    op.run(() =>
      event("workflows.model.input", "Sending model input", request),
    );
    let response: Response | undefined;
    const chunks: string[] = [];
    let done = false;
    function finish(error?: unknown) {
      if (done) return;
      done = true;
      op.run(() => {
        const refusal = response?.status === 401 || response?.status === 403;
        const body = refusal
          ? "[Authentication response omitted]"
          : streamEvents(chunks.join(""));
        const result = {
          status: response?.status,
          headers:
            response && !refusal ? Object.fromEntries(response.headers) : {},
          body,
          error:
            error instanceof Error
              ? error.message
              : error
                ? "interrupted"
                : undefined,
        };
        event("workflows.model.output", "Received model stream", result);
        event(
          "homelab.http.client.request",
          "OpenAI HTTP request",
          { request: details, response: result, elapsedMs: Date.now() - start },
          { "http.response.status_code": response?.status },
        );
        op.end(Boolean(error) || !response?.ok);
      });
    }
    try {
      response = await transport(url, { ...init, redirect: "error" });
      if (response.status === 401 || response.status === 403) {
        // Provider error details can echo credentials, including a superseded token.
        await response.body?.cancel().catch(() => {});
        throw Object.assign(Error("OpenAI request refused"), {
          statusCode: response.status,
        });
      }
      if (!response.body) {
        finish();
        return response;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const item = await reader.read();
            if (item.done) {
              chunks.push(decoder.decode());
              finish();
              controller.close();
              return;
            }
            chunks.push(decoder.decode(item.value, { stream: true }));
            controller.enqueue(item.value);
          } catch (e) {
            finish(e);
            controller.error(e);
          }
        },
        cancel(reason) {
          finish(reason ?? "cancel");
          return reader.cancel(reason);
        },
      });
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (e) {
      finish(e);
      throw e;
    }
  };
}

export function openai(
  token: () => string,
  transport: typeof fetch = fetch,
): Generate {
  return async ({
    prompt,
    tools,
    signal,
    purpose,
    sessionId,
    delta,
    maxOutputTokens,
  }) =>
    timed(
      "workflows.model.call",
      {
        "gen_ai.request.model": modelName,
        "workflows.attempt": randomUUID(),
        "workflows.purpose": purpose,
      },
      async () => {
        const provider = createOpenAI({
          apiKey: token(),
          // ChatGPT authorization derives Responses cache affinity from this
          // header. A prompt_cache_key in the body does not select the session.
          headers: sessionId ? { "session-id": sessionId } : undefined,
          baseURL: "https://api.openai.com/v1",
          fetch: http(transport),
        });
        const model = wrapLanguageModel({
          model: provider.responses(modelName),
          middleware: {
            specificationVersion: "v4",
            transformParams: async ({ params }) => ({
              ...params,
              providerOptions: {
                openai: {
                  store: false,
                  systemMessageMode: "developer",
                  parallelToolCalls: false,
                },
              },
            }),
          },
        });
        const response = await model.doStream({
          prompt,
          tools,
          abortSignal: signal,
          maxOutputTokens,
        });
        let text = "",
          finish = "",
          usage: Usage | undefined;
        const calls: Call[] = [];
        const parts: Parts = [];
        const texts = new Map<
          string,
          Extract<Parts[number], { type: "text" }>
        >();
        const reasoning = new Map<
          string,
          Extract<Parts[number], { type: "reasoning" }>
        >();
        for await (const part of response.stream) {
          signal.throwIfAborted();
          if (part.type === "error") throw part.error;
          if (part.type === "stream-start" && part.warnings.length) {
            event(
              "workflows.model.warning",
              "Provider request warnings",
              part.warnings,
            );
            throw Error("Provider could not represent the requested settings");
          }
          if (
            part.type === "text-start" ||
            part.type === "text-delta" ||
            part.type === "text-end"
          ) {
            let block = texts.get(part.id);
            if (!block) {
              block = { type: "text", text: "" };
              texts.set(part.id, block);
              parts.push(block);
            }
            const phase = part.providerMetadata?.openai?.phase;
            if (typeof phase === "string")
              block.providerOptions = { openai: { phase } };
            if (part.type === "text-delta") {
              text += part.delta;
              block.text += part.delta;
              delta?.(part.delta);
            }
          }
          if (
            part.type === "reasoning-start" ||
            part.type === "reasoning-end"
          ) {
            const metadata = part.providerMetadata?.openai;
            const key = String(metadata?.itemId ?? part.id);
            let item = reasoning.get(key);
            if (!item) {
              item = { type: "reasoning", text: "" };
              reasoning.set(key, item);
              parts.push(item);
            }
            if (typeof metadata?.reasoningEncryptedContent === "string")
              item.providerOptions = {
                openai: {
                  reasoningEncryptedContent: metadata.reasoningEncryptedContent,
                },
              };
          }
          if (part.type === "tool-call") {
            const namespace = part.providerMetadata?.openai?.namespace;
            calls.push({
              type: "tool-call",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: part.input,
              ...(typeof namespace === "string" && {
                providerOptions: { openai: { namespace } },
              }),
            });
            parts.push(calls.at(-1)!);
          }
          if (part.type === "finish") {
            usage = part.usage;
            finish = part.finishReason.unified;
          }
        }
        if (
          !usage ||
          !["stop", "tool-calls"].includes(finish) ||
          (!text.trim() && !calls.length)
        )
          throw Error("Incomplete model stream: " + finish);
        event(
          "workflows.model.completed",
          "Completed model step",
          { usage, finish, calls: calls.length },
          {
            "gen_ai.usage.input_tokens": usage.inputTokens.total,
            "gen_ai.usage.output_tokens": usage.outputTokens.total,
            "workflows.cache.read": usage.inputTokens.cacheRead,
            "workflows.cache.write": usage.inputTokens.cacheWrite,
          },
        );
        return {
          parts: parts.filter(
            (p) => p.type !== "reasoning" || p.providerOptions,
          ),
          text,
          calls,
          usage,
          finish,
        };
      },
    );
}
