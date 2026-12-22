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
import {
  CallToolResultSchema,
  ToolListChangedNotificationSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import { catalog, type Catalog, type Invocation } from "./protocol.ts";

export async function discover(
  client: Pick<Client, "listTools" | "getInstructions">,
): Promise<Catalog> {
  const tools: Catalog["tools"] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(
      cursor === undefined ? {} : { cursor },
      { timeout: 10000 },
    );
    for (const { name, description, inputSchema } of page.tools) {
      tools.push({ name, description, inputSchema });
    }
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error("Repeated Cua catalog cursor");
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  return catalog.parse({ instructions: client.getInstructions(), tools });
}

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
  const execute = async (invocation: Invocation, signal: AbortSignal) => {
    try {
      return CallToolResultSchema.parse(
        await client.callTool(invocation, CallToolResultSchema, {
          signal,
          timeout: 120000,
        }),
      );
    } catch (error) {
      // Surface a protocol refusal to the model. A timeout or broken transport
      // has an uncertain outcome and must close the session instead.
      if (
        error instanceof McpError &&
        [
          ErrorCode.MethodNotFound,
          ErrorCode.InvalidParams,
          ErrorCode.InvalidRequest,
        ].includes(error.code)
      )
        return {
          isError: true,
          content: [{ type: "text", text: error.message }],
        };
      throw error;
    }
  };
  try {
    for (let i = 0; i < 100 && !stopped && !existsSync(socket); i++)
      await delay(50);
    if (stopped || !existsSync(socket)) throw Error("No driver socket");
    await client.connect(transport, { timeout: 12000 });
    if (client.getServerVersion()?.name !== "cua-driver")
      throw Error("Expected Cua Driver.");
    // Reinitialize on a catalog change. Never rebind an in-flight call.
    client.setNotificationHandler(
      ToolListChangedNotificationSchema,
      async () => {
        await client.close();
      },
    );
    return { client, catalog: await discover(client), execute, close };
  } catch (e) {
    await close();
    throw Error(
      "Cannot start Cua Driver. Install cua-driver 0.83.0 or set CUA_DRIVER_PATH to its executable. No desktop fallback.",
    );
  }
}
