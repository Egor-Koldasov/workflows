export type DeviceStatus = {
  enabled: boolean;
  devices: { id: string; name: string; platform: string; tools: string[] }[];
};
export type Entry =
  | { id: string; role: "user" | "assistant"; text: string; queued?: boolean }
  | { id: string; role: "tool"; name: string; input: string; output?: string };
export type SendMessage = { id: string; text: string };
export type Thread = {
  revision: number;
  status: "idle" | "running" | "stopped" | "failed";
  problem?: string;
  activeId?: string;
  entries: Entry[];
  setup: { model: string; tools: string[] };
  raw?: {
    items: { id: string; kind: string; messages: unknown[] }[];
    queue: SendMessage[];
  };
};
