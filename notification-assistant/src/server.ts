import { MongoClient } from "mongodb";
import { randomUUID } from "node:crypto";
import { app } from "./app.js";
import { Settings, master } from "./settings.js";
import { Linear } from "./linear.js";
import { Agent } from "./agent.js";
import { Scripts } from "./scripts.js";

const port = Number(process.env.ASSISTANT_PORT ?? 4388);
const client = new MongoClient(
  process.env.ASSISTANT_MONGODB_URI ?? "mongodb://127.0.0.1:27017",
  { serverSelectionTimeoutMS: 4000, socketTimeoutMS: 10000 },
);
async function main() {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid port");
  const db = client.db("workflows_notification_assistant");
  const settings = new Settings(db, master());
  await settings.load();
  const owner = randomUUID();
  const lease = db.collection<{ _id: string; owner: string; expires: Date }>(
    "lease",
  );
  const claim = async () =>
    lease.updateOne(
      { _id: "worker", $or: [{ owner }, { expires: { $lt: new Date() } }] },
      { $set: { owner, expires: new Date(Date.now() + 30000) } },
      { upsert: true },
    );
  await claim();
  const scripts = new Scripts(db, settings, (id, source, text) =>
    agent.enqueue(id, source, text),
  );
  const agent: Agent = new Agent(db, settings, (source, text) =>
    scripts.tools(source, text),
  );
  await agent.init();
  const linear = new Linear(settings, (id, text) =>
    agent.enqueue(id, "linear", text),
  );
  settings.changed = () => {
    if (!stopping) linear.start();
  };
  let stopping = false;
  const api = app(port, agent, settings, linear, scripts.enabled);
  await api.listen({ host: "127.0.0.1", port });
  console.log("Assistant at http://127.0.0.1:" + port + "/");
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(heartbeat);
    clearInterval(tick);
    linear.stop();
    await Promise.all([api.close(), agent.stop(), scripts.stop()]);
    await lease.deleteOne({ _id: "worker", owner });
    await client.close();
  };
  const fatal = () => {
    console.error("Lost assistant database lease. Stopping.");
    void shutdown().finally(() => process.exit(1));
  };
  const heartbeat = setInterval(() => void claim().catch(fatal), 8000);
  const tick = setInterval(() => {
    void agent.tick().catch(() => console.error("Queue unavailable"));
    void scripts
      .tick()
      .catch(() => console.error("Worker database unavailable"));
  }, 750);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  linear.start();
}
main().catch(async () => {
  console.error(
    "Cannot start assistant. Check MongoDB, .private/key, port and existing worker lease (30s).",
  );
  await client.close();
  process.exitCode = 1;
});
