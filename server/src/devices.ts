import { randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import {
  device,
  result,
  type Device,
  type Action,
  type Outcome,
} from "../../connector/src/protocol.ts";

type Session = {
  info: Device;
  socket: WebSocket;
  pending?: { id: string; finish: (value: Outcome) => void };
};

// Only live sockets belong here. Never queue input for an offline or busy Mac.
export class Devices {
  private sessions = new Map<string, Session>();

  constructor(
    private token: string,
    private timeout = 15000,
  ) {
    if (!token) throw new Error("Missing connector token");
  }

  list() {
    return Array.from(this.sessions.values(), ({ info }) => info);
  }

  async computerUse(
    id: string,
    action: Action,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    if (signal?.aborted) return { error: "Stopped before dispatch." };
    const session = this.sessions.get(id);
    if (!session || session.socket.readyState !== WebSocket.OPEN)
      return { error: "Device offline. Check list_devices." };
    if (!session.info.tools.includes("computer_use"))
      return { error: "Device does not support computer_use." };
    if (session.pending)
      return { error: "Device busy. Send one action at a time." };

    return new Promise((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        finish({ error: "Device timed out. The action may have run." });
        session.socket.terminate();
      }, this.timeout);
      // A dispatched action may already have taken effect. Disconnect the
      // connector to stop its driver and discard the session's view handles.
      const abort = () => {
        finish({
          error: "Stopped while the device was working. Outcome unknown.",
        });
        session.socket.terminate();
      };
      signal?.addEventListener("abort", abort, { once: true });
      const finish = (value: Outcome) => {
        signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
        delete session.pending;
        resolve(value);
      };
      session.pending = { id: requestId, finish };
      session.socket.send(
        JSON.stringify({ id: requestId, tool: "computer_use", action }),
      );
    });
  }

  attach(api: FastifyInstance) {
    const sockets = new WebSocketServer({
      noServer: true,
      maxPayload: 4_100_000,
    });
    api.server.on("upgrade", (request, socket, head) => {
      const actual = Buffer.from(request.headers.authorization ?? "");
      const expected = Buffer.from(`Bearer ${this.token}`);
      if (
        request.url !== "/api/connector" ||
        request.headers.origin ||
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      ) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return;
      }
      sockets.handleUpgrade(request, socket, head, (ws) => this.register(ws));
    });
    api.addHook("preClose", async () => {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    });
  }

  private register(socket: WebSocket) {
    let session: Session | undefined;
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!session || !alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, 10000);
    socket.on("pong", () => {
      alive = true;
    });
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearInterval(heartbeat);
      if (!session) return;
      this.sessions.delete(session.info.id);
      session.pending?.finish({
        error: "Device disconnected. The action may have run.",
      });
    });
    socket.on("message", (data) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      try {
        const message = JSON.parse(data.toString());
        if (!session) {
          const info = device.parse(message);
          if (this.sessions.has(info.id))
            return socket.close(1008, "Device ID in use");
          session = { info, socket };
          this.sessions.set(info.id, session);
          return;
        }
        const response = result.parse(message);
        if (response.id === session.pending?.id)
          session.pending.finish(response.outcome);
      } catch {
        socket.close(1008, "Invalid message");
      }
    });
  }
}
