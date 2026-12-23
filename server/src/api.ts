import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { retryDatabase } from "../../core/src/journal.ts";
import { Authorization } from "./auth.ts";
import {
  startTelemetry,
  event,
  shutdown,
  timed,
} from "../../core/src/telemetry.ts";
import { createApi } from "./http.ts";

startTelemetry("workflows-api");
const auth = new Authorization(
  fileURLToPath(new URL("../../.env", import.meta.url)),
);
async function start() {
  const uri =
    process.env.MONGODB_URI ||
    readFileSync(join(homedir(), ".config/vps1-mongo/uri"), "utf8").trim();
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 5000,
    monitorCommands: true,
  });
  const db = client.db(process.env.MONGODB_DB || "workflows");
  client.on(
    "commandStarted",
    ({ commandName, command, requestId, databaseName }) => {
      if (databaseName === db.databaseName)
        event("workflows.mongo.request", "MongoDB operation", {
          commandName,
          requestId,
          databaseName,
          collection: command[commandName],
          filter: command.filter ?? command.query ?? command.updates?.[0]?.q,
          documents: command.documents?.length,
        });
    },
  );
  client.on(
    "commandSucceeded",
    ({ commandName, requestId, duration, reply: raw }) => {
      const reply = raw as {
        n?: number;
        nModified?: number;
        cursor?: { firstBatch?: unknown[] };
      };
      event("workflows.mongo.response", "MongoDB completed", {
        commandName,
        requestId,
        duration,
        matched: reply.n,
        updated: reply.nModified,
        rows: reply.cursor?.firstBatch?.length,
      });
    },
  );
  client.on("commandFailed", ({ commandName, requestId, duration, failure }) =>
    event("workflows.mongo.error", "MongoDB failed", {
      commandName,
      requestId,
      duration,
      error: failure.message,
    }),
  );
  await timed(
    "workflows.mongo.connect",
    { "db.namespace": db.databaseName },
    () => retryDatabase("connect", () => client.connect()),
  );
  const budget = Number(process.env.WORKFLOWS_CONTEXT_TOKENS || 100000);
  if (!Number.isSafeInteger(budget) || budget < 1024)
    throw Error("Invalid context budget");
  const { app, engine } = await createApi({
    db,
    root: fileURLToPath(new URL("../../core/", import.meta.url)),
    owner: process.env.ASSISTANT_USER_ID || "owner",
    generate: auth.generate,
    ready: auth.ready,
    prepare: auth.prepare,
    issue: auth.issue,
    connectorToken: process.env.CONNECTOR_TOKEN?.trim() ?? "",
    budget,
  });
  await app.listen({ host: "127.0.0.1", port: 3000 });
  event("workflows.service.start", "API listening", {
    port: 3000,
    budget,
    authReady: engine.ready(),
  });
  console.log(
    "Workflows API http://127.0.0.1:3000",
    engine.ready() ? "" : "Model access unavailable",
  );
  const renew = () =>
    timed("workflows.auth.check", {}, () => engine.refreshAccess()).catch(() =>
      console.error("Workflows authorization check failed"),
    );
  const timer = setInterval(renew, 15000);
  const close = async () => {
    clearInterval(timer);
    event("workflows.service.stop", "API stopping");
    await app.close();
    await auth.settled();
    await client.close();
    await shutdown();
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
  await Promise.all([renew(), engine.recover()]);
}
start().catch(async (error) => {
  event("workflows.service.failed", "Startup failed", { error: error.message });
  console.error(
    "Workflows startup failed. Check MongoDB, configuration and telemetry.",
  );
  await shutdown();
  process.exit(1);
});
