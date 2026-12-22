import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { connectDevice } from "./client.ts";
import { device } from "./protocol.ts";

const token = process.env.CONNECTOR_TOKEN?.trim();
if (!token)
  throw new Error("Set CONNECTOR_TOKEN on both the API and the device.");
if (process.platform !== "darwin")
  throw new Error("Computer use currently requires macOS.");
const { openCua } = await import("./cua.ts");
const url = process.env.CONNECTOR_URL || "ws://127.0.0.1:3000/api/connector";
const name = hostname().replace(/\.local$/, "");
const mac = {
  id: process.env.DEVICE_ID || name.toLowerCase().replace(/[^a-z0-9._-]/g, "-"),
  name: process.env.DEVICE_NAME || name,
  platform: "macOS",
  driver: "cua",
};

console.log(
  `Sharing ${mac.name} (${mac.id}) with ${new URL(url).host}. Press Ctrl+C to stop.`,
);
let retry = 1000;
while (true) {
  const { client, catalog, execute, close } = await openCua();
  const socket = connectDevice(
    url,
    token,
    device.parse({ ...mac, catalog }),
    async (invocation, signal) => {
      try {
        return await execute(invocation, signal);
      } catch {
        // A canceled or timed out dispatch has an unknown outcome. Drop this
        // session and its view handles instead of replaying the action.
        socket.terminate();
        return { error: "Cua connection lost. Inspect again before retrying." };
      }
    },
  );
  client.onclose = () => socket.terminate();
  const stop = () => {
    socket.terminate();
    void close().finally(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  socket.on("open", () => {
    console.log("Connected with", catalog.tools.length, "Cua tools");
    retry = 1000;
  });
  socket.on("error", (error) => console.error(error.message));
  const code = await new Promise<number>((resolve) =>
    socket.once("close", resolve),
  );
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  await close();
  // A stale session can take two heartbeats to disappear after a network break.
  if (code === 1008) {
    console.error("Registration refused. Check DEVICE_ID for conflicts.");
    retry = 25000;
  }
  console.log(`Disconnected. Retrying in ${retry / 1000}s…`);
  await delay(retry);
  retry = Math.min(30000, retry * 2);
}
