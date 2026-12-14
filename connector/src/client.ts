import WebSocket from "ws";
import { call, type Device, type Action, type Outcome } from "./protocol.ts";

export function connectDevice(
  url: string,
  token: string,
  device: Device,
  execute: (action: Action, signal: AbortSignal) => Promise<Outcome>,
) {
  const { protocol, hostname } = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (protocol !== "wss:" && !(local && protocol === "ws:"))
    throw new Error("Use wss:// for a remote connector.");

  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
    handshakeTimeout: 10000,
    maxPayload: 32768,
  });
  const session = new AbortController();
  const watchdog = setTimeout(() => socket.terminate(), 35000);
  socket.on("ping", () => watchdog.refresh());
  socket.on("close", () => {
    clearTimeout(watchdog);
    session.abort();
  });
  socket.on("error", () => socket.terminate());
  socket.on("open", () => socket.send(JSON.stringify(device)));

  let busy = false;
  socket.on("message", async (data) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    let request;
    try {
      request = call.parse(JSON.parse(data.toString()));
    } catch {
      socket.close(1008, "Invalid call");
      return;
    }
    if (busy) return socket.close(1008, "Concurrent call");
    busy = true;
    let outcome: Outcome;
    try {
      outcome = await execute(request.action, session.signal);
    } catch {
      outcome = { error: "Computer action failed. Check the connector." };
    } finally {
      busy = false;
    }
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ id: request.id, outcome }));
  });
  return socket;
}
