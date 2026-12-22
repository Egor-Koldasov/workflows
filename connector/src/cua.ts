import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { controls, type Call } from "./mac.ts";

// Direct stdio mode lacks the AppKit run loop needed for Cua's agent cursor.
// Own a private embedded daemon for exactly one authenticated connection.
export async function openCua() {
  const local = fileURLToPath(
    new URL(
      "../.cua-driver/CuaDriver.app/Contents/MacOS/cua-driver",
      import.meta.url,
    ),
  );
  const command =
    process.env.CUA_DRIVER_PATH || (existsSync(local) ? local : "cua-driver");
  const allowProfile = process.env.CUA_ALLOW_EXISTING_PROFILE === "1";
  const env = {
    ...getDefaultEnvironment(),
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
    CUA_DRIVER_RS_UPDATE_CHECK: "0",
  };
  const dir = await mkdtemp("/tmp/workflows-cua-");
  const socket = dir + "/driver.sock";
  const daemon = spawn(
    command,
    [
      "serve",
      "--embedded",
      "--no-automation-prompts",
      "--socket",
      socket,
      "--pid-file",
      dir + "/pid",
      ...(allowProfile ? ["--grant", "existing-profile"] : []),
    ],
    { stdio: "ignore", env },
  );
  const client = new Client({ name: "workflows-connector", version: "1" });
  let stopped = false;
  const exited = new Promise<void>((resolve) => {
    daemon.once("error", () => {
      stopped = true;
    });
    daemon.once("close", () => {
      stopped = true;
      resolve();
      void client.close();
    });
  });
  const kill = () => {
    if (!stopped) daemon.kill("SIGKILL");
  };
  process.once("exit", kill);
  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= (async () => {
      await client.close().catch(() => {});
      if (!stopped) daemon.kill();
      const timer = setTimeout(kill, 1500);
      await exited;
      clearTimeout(timer);
      process.off("exit", kill);
      await rm(dir, { force: true, recursive: true });
    })());
  }
  const transport = new StdioClientTransport({
    command,
    args: ["mcp", "--embedded", "--socket", socket],
    env,
    stderr: "ignore",
  });
  const call: Call = async (name, args, signal) =>
    CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }, undefined, {
        signal,
        timeout: 12000,
      }),
    );
  try {
    for (let i = 0; i < 100 && !stopped && !existsSync(socket); i++)
      await delay(50);
    if (stopped || !existsSync(socket)) throw Error("No driver socket");
    await client.connect(transport, { timeout: 12000 });
    if (client.getServerVersion()?.name !== "cua-driver")
      throw Error("Expected Cua Driver.");
    const tools = await client.listTools({}, { timeout: 10000 });
    for (const name of [
      "get_window_state",
      "list_apps",
      "list_windows",
      "get_browser_state",
      "move_cursor",
      "click",
      "check_permissions",
    ]) {
      if (!tools.tools.some((t) => t.name === name))
        throw Error("Unsupported Cua tools");
    }
    const permissions = await call(
      "check_permissions",
      { prompt: false, probe_direct_capture: false },
      AbortSignal.timeout(10000),
    );
    const p = permissions.structuredContent;
    if (p?.accessibility !== true || p.screen_recording !== true)
      throw Error(
        "Cua requires Accessibility and Screen Recording for the host running the connector. Check macOS Privacy & Security, then restart.",
      );
    return { client, execute: controls(call, allowProfile), close };
  } catch (e) {
    await close();
    if (e instanceof Error && e.message.startsWith("Cua requires")) throw e;
    throw Error(
      "Cannot start Cua Driver. Install cua-driver 0.83.0 or set CUA_DRIVER_PATH to its executable. No desktop fallback.",
    );
  }
}
