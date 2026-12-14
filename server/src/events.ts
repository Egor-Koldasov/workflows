import { createServer, type ServerResponse } from "node:http";
import type { MongoLoopStorage } from "../../core/src/db/mongodb/mongo-storage.ts";

// One revision check serves every connected client of this local user.
export function createEvents(
  store: MongoLoopStorage,
  userId: string,
  interval = 750,
) {
  const clients = new Set<ServerResponse>();
  let previous = 0;
  let reading = false;

  function broadcast(data: string) {
    for (const client of clients) {
      if (!client.write(data)) client.destroy();
    }
  }

  async function poll() {
    if (!clients.size || reading) return;
    reading = true;
    try {
      const row = await store.threads.findOne(
        { _id: userId },
        { projection: { revision: 1 } },
      );
      const revision = row?.revision ?? 0;
      if (revision !== previous) {
        previous = revision;
        broadcast(`data: ${revision}\n\n`);
      }
    } catch {
      for (const client of clients) client.end();
    } finally {
      reading = false;
    }
  }

  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/api/events") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    // The initial refresh closes the gap during an EventSource reconnect.
    response.write("retry: 2000\ndata: null\n\n");
    clients.add(response);
    response.on("close", () => clients.delete(response));
  });
  const timer = setInterval(poll, interval);
  const heartbeat = setInterval(() => broadcast(": keepalive\n\n"), 15000);
  return {
    server,
    close() {
      clearInterval(timer);
      clearInterval(heartbeat);
      for (const client of clients) client.end();
      server.close();
    },
  };
}
