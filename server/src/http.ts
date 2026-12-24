import Fastify, { type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "mongodb";
import { Engine } from "../../core/src/engine.ts";
import { Journal } from "../../core/src/journal.ts";
import type { Generate } from "../../core/src/model.ts";
import { begin, event } from "../../core/src/telemetry.ts";
import { Connections } from "./connections.ts";
import { cacheTraces } from "./cache.ts";
import { evaluationRoutes } from "./evaluations.ts";
import { view } from "./view.ts";
import { selectedUser } from "./user.ts";

const body = z.strictObject({
  id: z.uuid(),
  text: z.string().trim().min(1).max(16000),
});
const local = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/;
type Config = {
  db: Db;
  root: string;
  owner: string;
  generate: Generate;
  ready: () => boolean;
  prepare?: () => Promise<void>;
  issue?: () => string;
  connectorToken: string;
  budget?: number;
};
export async function createApi(config: Config) {
  const app = Fastify({ bodyLimit: 128 * 1024 });
  const peers = new Connections(config.connectorToken);
  peers.attach(app);
  const store = new Journal(config.db);
  await store.init();
  const defaultOwner = "personal:" + config.owner;
  function owner(req: FastifyRequest) {
    const id = selectedUser(new URL(req.url, "http://localhost").searchParams);
    if (id === undefined)
      throw Object.assign(Error("Invalid user"), { statusCode: 400 });
    return id === null ? defaultOwner : "test:" + id;
  }
  const listeners = new Map<string, Set<() => void>>();
  const timers = new Map<string, NodeJS.Timeout>();
  const engine = new Engine({
    ...config,
    store,
    devices: (id) => (id === defaultOwner ? peers.list() : []),
    notify: (id) => {
      if (!listeners.has(id) || timers.has(id)) return;
      timers.set(
        id,
        setTimeout(() => {
          timers.delete(id);
          listeners.get(id)?.forEach((update) => update());
        }, 90),
      );
    },
  });
  app.addHook("onRequest", (req, reply, done) => {
    const started = Date.now();
    const op = begin("homelab.http.server.request", {
      "http.request.method": req.method,
      "http.route": req.routeOptions.url ?? "unknown",
    });
    op.run(() => {
      reply.header("Cache-Control", "no-store");
      const origin = req.headers.origin;
      const isLocal =
        local.test(req.headers.host ?? "") &&
        (!origin || origin === "http://" + req.headers.host);
      const input = {
        requestId: req.id,
        method: req.method,
        url: req.url,
        headers: req.headers,
        route: req.routeOptions.url,
      };
      reply.raw.once("close", () =>
        op.run(() => {
          const failed = !reply.raw.writableFinished;
          event(
            "homelab.http.server.request",
            "API request completed",
            {
              ...input,
              body: req.body,
              status: reply.statusCode,
              responseHeaders: reply.getHeaders(),
              disconnected: failed,
              elapsedMs: Date.now() - started,
            },
            { "http.response.status_code": reply.statusCode },
          );
          op.end(failed || reply.statusCode >= 400);
        }),
      );
      if (!isLocal || req.headers["sec-fetch-site"] === "cross-site") {
        void reply.code(403).send({ error: "Local origin required" });
        return;
      }
      if (
        req.method === "POST" &&
        !/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")
      ) {
        void reply.code(415).send({ error: "Expected JSON" });
        return;
      }
      done();
    });
  });
  app.addHook("onSend", async (req, reply, payload) => {
    // Preserve the response by reference. Re-logging the same historical
    // request here would duplicate every screenshot on each inspection.
    const attempt =
      req.routeOptions.url === "/api/cache" && reply.statusCode === 200
        ? (req.query as { attempt?: string }).attempt
        : undefined;
    event("workflows.http.response", "API response body", {
      requestId: req.id,
      route: req.routeOptions.url,
      body:
        reply.statusCode === 200 &&
        req.routeOptions.url === "/api/evals/:run/trials/:trial"
          ? { source: "eval_trials_v1", ...(req.params as object) }
          : attempt && payload !== '{"request":null}'
            ? {
                request: {
                  source: "workflows.model.input",
                  attempt,
                  owner: owner(req),
                },
              }
            : payload,
      status: reply.statusCode,
    });
    return payload;
  });
  app.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
    event("workflows.http.error", "Request failed", {
      url: req.url,
      error: error.message,
    });
    const status =
      error instanceof z.ZodError ? 400 : (error.statusCode ?? 500);
    void reply
      .code(status)
      .send({
        error: status < 500 ? "Invalid request" : "Workflows unavailable",
      });
  });
  evaluationRoutes(app, config.db);
  app.get("/api/cache", (req, reply) => {
    if (req.headers["x-workflows-inspector"] !== "1")
      return reply.code(403).send({ error: "Inspector header required" });
    return cacheTraces(owner(req), req.query);
  });
  app.get("/api/devices", async (req) => {
    const id = owner(req);
    return {
      enabled: !!config.connectorToken && id === defaultOwner,
      devices: engine.options
        .devices(id)
        .map((d) => ({
          id: d.id,
          name: d.name,
          platform: "macOS",
          tools: d.tools.map((t) => t.name),
        })),
    };
  });
  app.get("/api/assistant", (req) =>
    view(
      engine,
      owner(req),
      new URL(req.url, "http://localhost").searchParams.get("view") ===
        "technical",
    ),
  );
  app.post("/api/assistant/messages", async (req, reply) => {
    await engine.send(owner(req), body.parse(req.body));
    return reply.code(202).send({ accepted: true });
  });
  app.post("/api/assistant/stop", async (req) => ({
    stopped: engine.stop(
      owner(req),
      z.strictObject({ activeId: z.uuid() }).parse(req.body).activeId,
    ),
  }));
  app.get("/api/events", (req, reply) => {
    const id = owner(req);
    const group = listeners.get(id) ?? new Set();
    listeners.set(id, group);
    reply.hijack();
    const out = reply.raw;
    out.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
    });
    const update = () => {
      if (out.destroyed) return;
      out.write("data: update\n\n");
      event("workflows.events.update", "Refresh signaled", {
        id,
        requestId: req.id,
      });
    };
    group.add(update);
    update();
    const pulse = setInterval(() => out.write(": alive\n\n"), 15000);
    event("workflows.events.open", "Live updates subscribed", { id });
    out.on("close", () => {
      clearInterval(pulse);
      group.delete(update);
      if (!group.size) listeners.delete(id);
      event("workflows.events.close", "Subscription closed", { id });
    });
    const close = () => out.end();
    app.server.once("workflows-close", close);
    out.once("close", () => app.server.off("workflows-close", close));
  });
  app.addHook("preClose", async () => {
    app.server.emit("workflows-close");
    await engine.close();
    for (const timer of timers.values()) clearTimeout(timer);
  });
  return { app, engine, peers };
}
