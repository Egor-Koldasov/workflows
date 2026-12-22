import { begin, link, clean, timed, event } from "../../core/src/telemetry.ts";
import WebSocket from "ws";
import {
  call,
  type Device,
  type Invocation,
  type Outcome,
} from "./protocol.ts";

export function connectDevice(
  url: string,
  token: string,
  device: Device,
  execute: (invocation: Invocation, signal: AbortSignal) => Promise<Outcome>,
) {
  const { protocol, hostname } = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (protocol !== "wss:" && !(local && protocol === "ws:"))
    throw new Error("Use wss:// for a remote connector.");

  const started = Date.now();
  const op = begin("homelab.http.client.request", {
    "http.request.method": "GET",
    "http.route": "/api/connector",
  });
  const parent = op.run(link);
  let headers: unknown,
    completed = false;
  function complete(
    status?: number,
    responseHeaders?: unknown,
    error?: string,
  ) {
    if (completed) return;
    completed = true;
    op.run(() =>
      event(
        "homelab.http.client.request",
        "Connector WebSocket upgrade",
        {
          method: "GET",
          url,
          headers,
          status,
          responseHeaders,
          error,
          elapsedMs: Date.now() - started,
        },
        { "http.response.status_code": status },
      ),
    );
    op.end(status !== 101);
  }
  const socket = new WebSocket(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(parent && {
        traceparent: `00-${parent.traceId}-${parent.spanId}-01`,
      }),
    },
    finishRequest(req) {
      headers = clean(req.getHeaders());
      req.end();
    },
    handshakeTimeout: 10000,
    maxPayload: 4_100_000,
  });
  socket.once("upgrade", (res) => complete(res.statusCode, res.headers));
  socket.once("unexpected-response", (_req, res) => {
    complete(
      res.statusCode,
      res.headers,
      "Upgrade refused. Untrusted response body omitted.",
    );
    res.destroy();
    socket.terminate();
  });
  socket.once("error", (error) =>
    complete(undefined, undefined, error.message),
  );
  socket.once("close", () =>
    complete(undefined, undefined, "Connection closed"),
  );
  const session = new AbortController();
  const watchdog = setTimeout(() => socket.terminate(), 35000);
  socket.on("ping", () => watchdog.refresh());
  socket.on("close", () => {
    clearTimeout(watchdog);
    session.abort();
  });
  socket.on("error", () => socket.terminate());
  socket.on("open", () => socket.send(JSON.stringify(device)));

  let busy = false;
  socket.on("message", async (data) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    let request;
    try {
      request = call.parse(JSON.parse(data.toString()));
    } catch {
      socket.close(1008, "Invalid call");
      return;
    }
    if (
      !device.catalog.tools.some(
        (tool) => tool.name === request.invocation.name,
      )
    )
      return socket.close(1008, "Unknown MCP tool");
    if (busy) return socket.close(1008, "Concurrent call");
    busy = true;
    let outcome: Outcome;
    try {
      const action = request.invocation;
      outcome = await timed(
        "workflows.connector.execute",
        { "workflows.device": device.id, "workflows.action": action.name },
        async () => {
          const result = await execute(action, session.signal);
          event("workflows.connector.result", "Device tool completed", {
            action,
            result,
          });
          return result;
        },
        request.trace,
      );
    } catch {
      outcome = { error: "Computer action failed. Check the connector." };
    } finally {
      busy = false;
    }
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ id: request.id, outcome }));
  });
  return socket;
}
