// Public, provider-independent JSON shared by assistant clients.
export type Entry =
  | { id: string; role: "user" | "assistant"; text: string; queued?: boolean }
  | { id: string; role: "tool"; name: string; input: string; output?: string };

export type Thread = {
  revision: number;
  status: "running" | "idle" | "failed";
  entries: Entry[];
};

export type SendMessage = { id: string; text: string };
