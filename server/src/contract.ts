// Public, provider-independent JSON shared by assistant clients.
import type { DeviceInfo } from "../../connector/src/protocol.ts";

export type DeviceStatus = {
  enabled: boolean;
  devices: DeviceInfo[];
  targetId?: string;
};

export type Entry =
  | { id: string; role: "user" | "assistant"; text: string; queued?: boolean }
  | { id: string; role: "tool"; name: string; input: string; output?: string };

export type Thread = {
  revision: number;
  status: "running" | "idle" | "failed" | "stopped";
  activeId?: string;
  problem?: string;
  entries: Entry[];
  setup: { model: string; tools: string[] };
  raw?: {
    items: {
      id: string;
      isGenerated: boolean;
      model?: string;
      providerApiName: string;
      providerApiData: unknown;
    }[];
    queue: { id: string; data: unknown; status: number }[];
  };
};

export type SendMessage = { id: string; text: string };
