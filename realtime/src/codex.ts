import { execFile } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import WebSocket from "ws";

// FD 3 lets each shell use the same App Server connection without a listening port.
export const rpcFunction = String.raw`
function codex-rpc() {
  local reply
  printf '%s %s\n' "$1" "$2" >&3 &&
    IFS= read -r reply <&3 &&
    printf '%s\n' "$reply"
}
`;

const progress = new Set([
  "turn/started",
  "turn/completed",
  "thread/status/changed",
  "item/completed",
]);

export class AppServer {
  private socket?: WebSocket;
  private sequence = 0;
  private pending = new Map<string | number, string>();
  private events: object[] = [];

  close() {
    this.socket?.terminate();
    this.socket = undefined;
    this.pending.clear();
    this.events = [];
  }

  private async connect(env: NodeJS.ProcessEnv, signal: AbortSignal) {
    const { stdout } = await promisify(execFile)(
      "codex",
      ["app-server", "daemon", "version"],
      {
        env,
        signal,
        timeout: 4000,
        maxBuffer: 16384,
      },
    );
    signal.throwIfAborted();
    const { socketPath, status } = JSON.parse(stdout);
    if (status !== "running" || !socketPath)
      throw Error("Codex daemon unavailable");
    const ws = new WebSocket(`ws+unix://${socketPath}:/`, {
      handshakeTimeout: 4000,
    });
    this.socket = ws;
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      if (this.socket === ws) this.close();
    });
    ws.on("message", (data) => {
      if (this.socket !== ws) return;
      const msg = JSON.parse(data.toString());
      const { id, method, params } = msg;
      if (!method) ws.emit(`reply:${id}`, msg);
      else if (id != null) {
        const text = JSON.stringify(msg);
        this.pending.set(
          id,
          text.length <= 3000 ? text : `${method} (truncated, review in Codex)`,
        );
      } else if (method === "serverRequest/resolved") {
        this.pending.delete(params.requestId);
      } else if (progress.has(method)) {
        this.events.push({
          method,
          threadId: params.threadId,
          turnId: params.turnId ?? params.turn?.id,
          status: params.turn?.status ?? params.status,
          item: params.item?.type,
        });
        if (this.events.length > 12) this.events.shift();
      }
    });
    try {
      await once(ws, "open", { signal });
      const init = await this.request(
        ws,
        "initialize",
        {
          clientInfo: { name: "workflows_voice", version: "1" },
          capabilities: { experimentalApi: true },
        },
        signal,
      );
      if (init.error) throw Error("Codex initialization failed");
      ws.send(JSON.stringify({ method: "initialized" }));
      return ws;
    } catch (error) {
      if (ws === this.socket) this.close();
      throw error;
    }
  }

  private async request(
    ws: WebSocket,
    method: string,
    params: object,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const id = ++this.sequence;
    const closed = new AbortController();
    const abort = () => closed.abort();
    ws.once("close", abort);
    try {
      const waiting = once(ws, `reply:${id}`, {
        signal: AbortSignal.any([
          signal,
          closed.signal,
          AbortSignal.timeout(12000),
        ]),
      });
      ws.send(JSON.stringify({ id, method, params }));
      const [msg] = await waiting;
      return msg.error ? { error: msg.error } : msg.result;
    } finally {
      ws.off("close", abort);
    }
  }

  async serve(pipe: Duplex, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    pipe.on("error", () => pipe.destroy());
    const lines = createInterface({ input: pipe });
    for await (const line of lines) {
      if (signal.aborted) return;
      let result;
      try {
        result = await this.run(line, env, signal);
      } catch {
        result = {
          error:
            "Codex request failed. Check JSON, daemon status and live thread state before retrying.",
        };
      }
      if (signal.aborted) return;
      const text = JSON.stringify(result ?? null);
      pipe.write(
        (text.length > 64000
          ? JSON.stringify({
              error: "Result too large. Request a smaller page.",
            })
          : text) + "\n",
      );
    }
  }

  private async run(line: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    signal.throwIfAborted();
    const [method, ...args] = line.split(" ");
    const params = JSON.parse(args.join(" ") || "{}");
    if (method === "events")
      return {
        pending: [...this.pending.values()],
        events: this.events.splice(0),
      };
    if (method === "reply") {
      const { id, result } = params;
      const request = this.pending.get(id);
      if (!this.socket || !request?.startsWith("{") || !result)
        return { error: "No complete pending request or result. Check Codex." };
      this.socket.send(JSON.stringify({ id, result }));
      this.pending.delete(id);
      return { sent: id };
    }
    const ws = this.socket ?? (await this.connect(env, signal));
    const result = await this.request(ws, method, params, signal);
    // Avoid sending whole session configurations or histories for metadata reads.
    if (result?.thread && !params.includeTurns) {
      const { id, name, cwd, projectId, status, updatedAt } = result.thread;
      return { thread: { id, name, cwd, projectId, status, updatedAt } };
    }
    return result;
  }
}
