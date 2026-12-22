import { createServer, type ServerResponse } from "node:http";
import type { MongoLoopStorage } from "../../core/src/db/mongodb/mongo-storage.ts";
import { selectedUser, threadKey } from "./user.ts";

// Poll only subscribed identities. Revisions and broadcasts stay per user.
export function createEvents(
  store: MongoLoopStorage,
  userId: string,
  interval = 750,
) {
  const groups = new Map<
    string,
    { clients: Set<ServerResponse>; revision: number }
  >();
  let reading = false;
  async function poll() {
    if (!groups.size || reading) return;
    reading = true;
    try {
      const ids = [...groups.keys()];
      const rows = await store.threads
        .find({ _id: { $in: ids } }, { projection: { revision: 1 } })
        .toArray();
      const revisions = new Map(rows.map((r) => [r._id, r.revision]));
      for (const id of ids) {
        const group = groups.get(id);
        const revision = revisions.get(id) ?? 0;
        if (!group || group.revision === revision) continue;
        group.revision = revision;
        for (const client of group.clients)
          if (!client.write("data: " + revision + "\n\n")) client.destroy();
      }
    } catch {
      for (const { clients } of groups.values())
        for (const client of clients) client.end();
    } finally {
      reading = false;
    }
  }
  const server = createServer((request, response) => {
    if (
      request.method !== "GET" ||
      request.url?.split("?", 1)[0] !== "/api/events"
    ) {
      response.writeHead(404).end();
      return;
    }
    const user = selectedUser(
      new URL(request.url, "http://localhost").searchParams,
    );
    if (user === undefined) {
      response.writeHead(400).end();
      return;
    }
    const id = threadKey(user, userId);
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    response.write("retry: 2000\ndata: null\n\n");
    const group = groups.get(id) ?? {
      clients: new Set<ServerResponse>(),
      revision: 0,
    };
    groups.set(id, group);
    group.clients.add(response);
    response.on("close", () => {
      group.clients.delete(response);
      if (!group.clients.size) groups.delete(id);
    });
  });
  const timer = setInterval(poll, interval);
  const heartbeat = setInterval(() => {
    for (const { clients } of groups.values())
      for (const client of clients)
        if (!client.write(": keepalive\n\n")) client.destroy();
  }, 15000);
  return {
    server,
    close() {
      clearInterval(timer);
      clearInterval(heartbeat);
      for (const { clients } of groups.values())
        for (const client of clients) client.end();
      server.close();
    },
  };
}
