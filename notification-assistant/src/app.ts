import Fastify from "fastify";
import files from "@fastify/static";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Agent } from "./agent.js";
import { patch, type Settings } from "./settings.js";
import type { Linear } from "./linear.js";

export function app(
  port: number,
  agent: Agent,
  settings: Settings,
  linear: Linear,
  codeMode: boolean,
  root = fileURLToPath(new URL("public/", import.meta.url)),
) {
  const api = Fastify({ bodyLimit: 65536, logger: false });
  const hosts = ["127.0.0.1:" + port, "localhost:" + port];
  api.addHook("onRequest", async (req, reply) => {
    reply.headers({
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    });
    const { host, origin } = req.headers;
    if (
      !host ||
      !hosts.includes(host) ||
      (origin && origin !== "http://" + host) ||
      req.headers["sec-fetch-site"] === "cross-site" ||
      (req.routeOptions.url?.startsWith("/api/") &&
        req.headers["x-assistant"] !== "1")
    )
      return reply.code(403).send({ error: "Forbidden" });
  });
  api.setErrorHandler((err, _, reply) => {
    const invalid =
      err instanceof z.ZodError ||
      !!(err as { statusCode?: number }).statusCode;
    reply
      .code(invalid ? 400 : 503)
      .send({
        error: invalid
          ? "Check the supplied fields."
          : "Database unavailable. Please retry.",
      });
  });
  api.get("/api/state", async () => {
    const [turns, alerts] = await Promise.all([agent.page(), agent.alerts()]);
    return {
      turns,
      alerts,
      settings: settings.public(),
      integration: linear.status,
      codeMode,
      error: agent.status,
    };
  });
  api.get("/api/history", async (req) =>
    agent.page(
      z.object({ before: z.coerce.number().int().positive() }).parse(req.query)
        .before,
    ),
  );
  api.post("/api/settings", async (req) => {
    await settings.update(patch.parse(req.body));
    return settings.public();
  });
  api.post("/api/chat", async (req) => {
    const { id, text } = z
      .strictObject({ id: z.uuid(), text: z.string().trim().min(1).max(12000) })
      .parse(req.body);
    await agent.enqueue("user:" + id, "user", text);
    return { queued: true };
  });
  api.post("/api/ack", async (req) => {
    const { id } = z
      .strictObject({ id: z.string().min(1).max(180) })
      .parse(req.body);
    await agent.ack(id);
    return { ok: true };
  });
  api.register(files, { root });
  return api;
}
