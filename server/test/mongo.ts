import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep tests independent of the project's .env and any running database.
export async function testMongo() {
  if (process.env.TEST_MONGODB_URI) {
    return { uri: process.env.TEST_MONGODB_URI, close: async () => {} };
  }
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string")
    throw new Error("No test port available");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const path = await mkdtemp(join(tmpdir(), "workflows-test-"));
  const processHandle = spawn(
    "mongod",
    [
      "--dbpath",
      path,
      "--port",
      String(address.port),
      "--bind_ip",
      "127.0.0.1",
      "--logpath",
      join(path, "test.log"),
    ],
    { stdio: "ignore" },
  );
  try {
    await once(processHandle, "spawn");
  } catch {
    await rm(path, { recursive: true });
    throw new Error("Install mongod or set TEST_MONGODB_URI to a test server.");
  }
  return {
    uri: "mongodb://127.0.0.1:" + address.port,
    async close() {
      if (processHandle.kill()) await once(processHandle, "exit");
      await rm(path, { recursive: true });
    },
  };
}
