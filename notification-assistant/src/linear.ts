import WebSocket from "ws";
import { z } from "zod";
import type { Settings } from "./settings.js";

const fields =
  "id createdAt type actor { name } ... on IssueNotification { issue { identifier title url } comment { body } }";
const subscription =
  "subscription Personal { notificationCreated { " + fields + " } }";
const query =
  "query Personal($since: DateTimeOrDuration!) { notifications(first: 50, filter: {createdAt:{gte:$since}}) { nodes { " +
  fields +
  " } } }";
const notice = z.object({
  id: z.string().min(1).max(128),
  createdAt: z.iso.datetime({ offset: true }),
  type: z.string(),
  actor: z.object({ name: z.string() }).nullish(),
  issue: z
    .object({ identifier: z.string(), title: z.string(), url: z.string() })
    .nullish(),
  comment: z.object({ body: z.string() }).nullish(),
});
export type Notice = z.infer<typeof notice>;
export function describe(n: Notice) {
  return [
    n.type,
    n.actor?.name,
    n.issue && n.issue.identifier + " " + n.issue.title,
    n.issue?.url,
    n.comment?.body,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 4000);
}
export async function inbox(key: string, since: number) {
  const response = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(12000),
    headers: { Authorization: key, "content-type": "application/json" },
    body: JSON.stringify({
      query,
      variables: { since: new Date(since).toISOString() },
    }),
  });
  if (!response.ok) throw Error("Linear HTTP " + response.status);
  const result = await response.json();
  if (result.errors) throw Error("Linear query rejected");
  return z.array(notice).parse(result.data.notifications.nodes);
}

export class Linear {
  status = "Off";
  private stopCurrent = () => {};
  constructor(
    private settings: Settings,
    private emit: (id: string, text: string) => Promise<void>,
    private socket = (key: string) =>
      new WebSocket("wss://api.linear.app/graphql", "graphql-transport-ws", {
        headers: { Authorization: key },
        followRedirects: false,
        handshakeTimeout: 12000,
        maxPayload: 1024 * 1024,
      }),
    private poll = inbox,
    private retryMs = 60000,
  ) {}
  stop() {
    this.stopCurrent();
    this.status = "Off";
  }
  start() {
    this.stop();
    const { linear, enabled } = this.settings.value;
    if (!enabled || !linear) return;
    const start = Date.now();
    let active = true,
      ws: WebSocket | undefined,
      watch: NodeJS.Timeout | undefined,
      retry: NodeJS.Timeout | undefined;
    let since = start,
      failures = 0;
    const deliver = async (item: Notice) => {
      if (!active || Date.parse(item.createdAt) < start) return;
      await this.emit("linear:" + item.id, this.settings.clean(describe(item)));
    };
    const fallback = async () => {
      if (!active) return;
      const at = Date.now();
      this.status = "Subscription offline · checking inbox";
      try {
        const items = await this.poll(linear, Math.max(since, at - 1200000));
        if (!active) return;
        for (const item of items.reverse()) await deliver(item);
        since = Math.max(start, at - 30000);
        failures = 0;
        this.status =
          "Polling every minute · subscription offline" +
          (items.length === 50 ? " · latest 50 only" : "");
      } catch (e) {
        if (!active) return;
        failures++;
        this.status =
          (e instanceof Error && /^Linear HTTP \d+$/.test(e.message)
            ? e.message
            : "Linear check failed") + " · retrying";
      }
      if (active)
        retry = setTimeout(connect, this.retryMs * 2 ** Math.min(failures, 4));
    };
    const connect = () => {
      if (!active) return;
      this.status = "Connecting";
      try {
        ws = this.socket(linear);
      } catch {
        void fallback();
        return;
      }
      const socket = ws;
      let last = Date.now(),
        ready = false,
        closed = false;
      const end = () => {
        if (closed || !active) return;
        closed = true;
        clearInterval(watch);
        socket.terminate();
        void fallback();
      };
      const send = (data: unknown) => socket.send(JSON.stringify(data));
      watch = setInterval(() => {
        if (Date.now() - last > (ready ? 70000 : 14000)) end();
        else if (ready) send({ type: "ping" });
      }, 10000);
      socket.onopen = () => {
        if (active && !closed)
          send({ type: "connection_init", payload: { Authorization: linear } });
      };
      socket.onmessage = async (event) => {
        if (!active || closed) return;
        try {
          last = Date.now();
          const msg = JSON.parse(String(event.data));
          if (ready && ["ping", "pong", "next"].includes(msg.type))
            since = Math.max(since, last - 60000);
          if (msg.type === "ping") send({ type: "pong" });
          if (msg.type === "connection_ack" && !ready) {
            ready = true;
            send({
              id: "personal",
              type: "subscribe",
              payload: { query: subscription },
            });
            this.status = "Subscription requested · waiting for events";
          }
          if (
            msg.type === "error" ||
            msg.type === "complete" ||
            msg.payload?.errors
          )
            return end();
          if (msg.type === "next" && msg.id === "personal" && ready) {
            await deliver(notice.parse(msg.payload.data.notificationCreated));
            if (active && !closed) this.status = "Receiving notifications";
          }
        } catch {
          end();
        }
      };
      socket.onclose = socket.onerror = end;
    };
    this.stopCurrent = () => {
      active = false;
      clearTimeout(retry);
      clearInterval(watch);
      ws?.terminate();
    };
    connect();
  }
}
