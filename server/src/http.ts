import Fastify, { type FastifyRequest } from "fastify";
import { selectedUser } from "./user.ts";
import { z } from "zod";
import type { Assistant } from "./assistant.ts";

const message = z.strictObject({
  id: z.uuid(),
  text: z.string().trim().min(1).max(16000),
});
const webRtcSessionBody = z.strictObject({
  sdp: z.string().min(1),
});

export function createApi(assistant: Assistant) {
  function chat(request: FastifyRequest) {
    const user = selectedUser(
      new URL(request.url, "http://localhost").searchParams,
    );
    if (user === undefined)
      throw Object.assign(Error("Invalid user"), { statusCode: 400 });
    return assistant.forUser(user);
  }
  const api = Fastify({ bodyLimit: 128 * 1024 });
  assistant.devices?.attach(api);
  api.get("/api/devices", (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return {
      enabled: !!assistant.devices,
      devices: assistant.devices?.list() ?? [],
      targetId: assistant.devices?.target()?.id,
    };
  });
  api.setErrorHandler((error: { statusCode?: number }, _request, reply) => {
    const code = error.statusCode ?? 500;
    reply.code(code).send({
      error: code >= 500 ? "Assistant unavailable" : "Invalid request",
    });
  });

  api.get<{ Querystring: { view?: string } }>(
    "/api/assistant",
    (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return chat(request).read(request.query.view === "technical");
    },
  );

  api.post("/api/assistant/messages", async (request, reply) => {
    const body = message.safeParse(request.body);
    if (!body.success) {
      return reply
        .code(400)
        .send({ error: "Expected a message UUID and 1–16,000 characters" });
    }
    await chat(request).send(body.data);
    return reply.code(202).send({ id: body.data.id });
  });

  api.post("/api/assistant/stop", async (request, reply) => {
    const body = z.strictObject({ activeId: z.uuid() }).safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ error: "Expected the active turn ID" });
    return { stopped: chat(request).cancel(body.data.activeId) };
  });

  api.post("/api/webrtc-session", async (request, reply) => {
    const body = webRtcSessionBody.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: body.error.message });
    }
  });

  api.addHook("onClose", () => assistant.stop());
  return api;
}
