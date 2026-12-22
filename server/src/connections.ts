import type { FastifyInstance } from "fastify";
import { WebSocketServer, WebSocket } from "ws";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { LanguageModelV4ToolResultOutput as Output } from "@ai-sdk/provider";
import { device, result, type Outcome } from "../../connector/src/protocol.ts";
import { event, link, begin } from "../../core/src/telemetry.ts";
import type { Device } from "../../core/src/tools.ts";

function format(value: Outcome): Output {
  if ("error" in value) return { type: "error-text", value: value.error };
  const parts: Extract<Output, { type: "content" }>["value"] = [];
  if (value.isError)
    parts.push({ type: "text", text: "Tool failed (isError=true)" });
  for (const item of value.content) {
    if (
      item.type === "image" &&
      typeof item.data === "string" &&
      typeof item.mimeType === "string" &&
      /^image\/(jpeg|png|gif|webp)$/.test(item.mimeType)
    )
      parts.push({
        type: "file",
        mediaType: item.mimeType,
        data: { type: "data", data: item.data },
        providerOptions: { openai: { imageDetail: "high" } },
      });
    else
      parts.push({
        type: "text",
        text:
          item.type === "text" && typeof item.text === "string"
            ? item.text
            : JSON.stringify(item),
      });
  }
  if (value.structuredContent)
    parts.push({
      type: "text",
      text: JSON.stringify({ structuredContent: value.structuredContent }),
    });
  return parts.length
    ? { type: "content", value: parts }
    : { type: "text", value: "Empty result." };
}
const refused = (value: string): Output => ({ type: "error-text", value });
export class Connections {
  private sessions = new Map<string, Device>();
  private hub = new WebSocketServer({
    noServer: true,
    maxPayload: 32 * 1024 * 1024,
  });
  constructor(
    readonly secret: string,
    private timeout = 125000,
  ) {}
  list() {
    return [...this.sessions.values()].filter((d) => d.online());
  }
  attach(app: FastifyInstance) {
    const responses = new WeakMap<object, Record<string, string>>();
    this.hub.on("headers", (lines, req) => {
      responses.set(
        req,
        Object.fromEntries(
          lines.slice(1).map((line) => {
            const colon = line.indexOf(":");
            return [line.slice(0, colon), line.slice(colon + 1).trim()];
          }),
        ),
      );
    });
    app.server.on("upgrade", (req, socket, head) => {
      const started = Date.now();
      const expected = Buffer.from("Bearer " + this.secret),
        sent = Buffer.from(req.headers.authorization ?? "");
      const ok =
        this.secret &&
        req.url === "/api/connector" &&
        !req.headers.origin &&
        sent.length === expected.length &&
        timingSafeEqual(sent, expected);
      const parent =
        ok &&
        /^00-([a-f0-9]{32})-([a-f0-9]{16})-01$/.exec(
          String(req.headers.traceparent ?? ""),
        );
      const op = begin(
        "homelab.http.server.request",
        { "http.route": "/api/connector", "http.request.method": "GET" },
        parent
          ? { traceId: parent[1], spanId: parent[2], traceFlags: 1 }
          : undefined,
      );
      const failed = () => finish(undefined, undefined);
      const finish = (status?: number, responseHeaders?: unknown) => {
        socket.off("close", failed);
        op.run(() =>
          event(
            "homelab.http.server.request",
            "Device WebSocket upgrade",
            {
              method: req.method,
              url: req.url,
              headers: req.headers,
              status,
              responseHeaders,
              elapsedMs: Date.now() - started,
              disconnected: !status,
            },
            { "http.response.status_code": status },
          ),
        );
        op.end(status !== 101);
      };
      if (!ok) {
        finish(401, { connection: "close" });
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return;
      }
      socket.once("close", failed);
      this.hub.handleUpgrade(req, socket, head, (ws) => {
        finish(101, responses.get(req));
        this.accept(ws);
      });
    });
    app.addHook("preClose", async () => {
      for (const socket of this.hub.clients) socket.terminate();
      this.hub.close();
    });
  }
  private accept(ws: WebSocket) {
    let session: Device | undefined,
      alive = true;
    let pending: { id: string; done: (out: Output) => void } | undefined;
    const heartbeat = setInterval(() => {
      if (!session || !alive) {
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, 10000);
    ws.on("pong", () => {
      alive = true;
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clearInterval(heartbeat);
      if (session && this.sessions.get(session.id) === session)
        this.sessions.delete(session.id);
      pending?.done(
        refused(
          "Disconnected. Action outcome unknown. Do not retry automatically.",
        ),
      );
      event("workflows.device.disconnected", "Device disconnected", {
        device: session?.id,
      });
    });
    ws.on("message", (raw) => {
      try {
        const data = JSON.parse(raw.toString());
        if (session) {
          const response = result.parse(data);
          if (response.id !== pending?.id) throw Error("Unknown action");
          pending.done(format(response.outcome));
          return;
        }
        const { id, name, catalog } = device.parse(data);
        if (this.sessions.has(id)) throw Error("Duplicate device");
        const online = () =>
          ws.readyState === WebSocket.OPEN && this.sessions.get(id) === session;
        session = {
          id,
          name,
          tools: catalog.tools,
          instructions: catalog.instructions,
          online,
          async call(tool, args, signal) {
            if (
              !online() ||
              signal.aborted ||
              pending ||
              !catalog.tools.some((d) => d.name === tool)
            )
              return refused(
                "Device unavailable, busy or tool unknown. Nothing dispatched.",
              );
            const requestId = randomUUID();
            const message = JSON.stringify({
              id: requestId,
              invocation: { name: tool, arguments: args },
              trace: link(),
            });
            if (Buffer.byteLength(message) > 4100000)
              return refused("Request too large. Nothing dispatched.");
            return new Promise<Output>((resolve) => {
              function done(output: Output) {
                clearTimeout(deadline);
                signal.removeEventListener("abort", stop);
                pending = undefined;
                resolve(output);
              }
              function stop() {
                done(
                  refused(
                    "Device action interrupted. Outcome unknown. Do not retry automatically.",
                  ),
                );
                ws.terminate();
              }
              const deadline = setTimeout(stop, timeout);
              pending = { id: requestId, done };
              signal.addEventListener("abort", stop, { once: true });
              ws.send(message, (error) => {
                if (error) ws.terminate();
              });
            });
          },
        };
        this.sessions.set(id, session);
        event("workflows.device.connected", "Device registered", {
          id,
          tools: catalog.tools.length,
        });
      } catch {
        ws.close(1008, "Invalid device registration or response");
      }
    });
    const timeout = this.timeout;
  }
}
