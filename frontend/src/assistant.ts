import { selectedUser } from "../../server/src/user.ts";
import { useEffect, useState } from "react";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type {
  DeviceStatus,
  SendMessage,
  Thread,
} from "../../server/src/contract.ts";

// The query is fixed for this page load. Never persist it in shared tab storage.
export const user = selectedUser(new URLSearchParams(window.location.search));
function scoped(path: string) {
  if (user === undefined) throw Error("Invalid test user");
  return user === null
    ? path
    : path +
        (path.includes("?") ? "&" : "?") +
        "user=" +
        encodeURIComponent(user);
}

export function useDevices() {
  return useQuery({
    queryKey: ["devices", user],
    queryFn: async ({ signal }): Promise<DeviceStatus> => {
      const response = await fetch(scoped("/api/devices"), { signal });
      if (!response.ok) throw new Error("Cannot load devices");
      return response.json();
    },
    refetchInterval: 3000,
  });
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(scoped("/api/assistant" + url), options);
  if (!response.ok) throw new Error("Request failed");
  return response.json();
}

export function postMessage(message: SendMessage) {
  return request("/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(message),
  });
}

export function stopTurn(activeId: string) {
  return request<{ stopped: boolean }>("/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ activeId }),
  });
}

export const assistantKey = ["assistant", user];

export function useAssistant(technical: boolean) {
  const client = useQueryClient();
  const [live, setLive] = useState(false);
  useEffect(() => {
    const source = new EventSource(scoped("/api/events"));
    source.onerror = () => setLive(false);
    let dirty = false,
      reading = false,
      disposed = false;
    source.onmessage = async () => {
      setLive(true);
      dirty = true;
      if (reading) return;
      reading = true;
      try {
        while (dirty && !disposed) {
          dirty = false;
          await client.invalidateQueries(
            { queryKey: assistantKey },
            { cancelRefetch: false },
          );
        }
      } finally {
        reading = false;
      }
    };
    return () => {
      disposed = true;
      source.close();
    };
  }, [client]);

  const thread = useQuery({
    queryKey: [...assistantKey, technical],
    queryFn: ({ signal }) =>
      request<Thread>(technical ? "?view=technical" : "", { signal }),
    placeholderData: keepPreviousData,
    gcTime: technical ? 0 : undefined,
    refetchInterval: (query) => {
      if (query.state.data?.status === "running") return 3000;
      return live && query.state.status !== "error" ? false : 5000;
    },
  });
  return { thread, live: live && !thread.isError };
}
