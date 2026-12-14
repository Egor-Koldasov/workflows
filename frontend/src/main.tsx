import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Activity, Clock3, LoaderCircle, Settings2, X } from "lucide-react";
import { useAssistant } from "./assistant.ts";
import { Conversation, ToolCall } from "./Conversation.tsx";
import { Composer, type Panel } from "./Composer.tsx";
import "@fontsource-variable/dm-sans";
import "./style.css";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1 } },
});
function Brand() {
  return (
    <div className="brand">
      <img src="/icon.svg" width="29" height="29" alt="" />
      Workflows
    </div>
  );
}

function usePreference(key: string) {
  const [value, setValue] = useState(
    () => localStorage.getItem(key) !== "false",
  );
  return [
    value,
    () => {
      localStorage.setItem(key, String(!value));
      setValue(!value);
    },
  ] as const;
}

function App() {
  const { thread, live } = useAssistant();
  const empty = thread.data?.entries.length === 0;
  const [showTools, toggleTools] = usePreference("showTools");
  const [enterSends, toggleEnter] = usePreference("enterSends");
  const [panel, setPanel] = useState<Panel>("Settings");
  const dialog = useRef<HTMLDialogElement>(null);
  const calls =
    thread.data?.entries.filter((entry) => entry.role === "tool") ?? [];
  function open(name: Panel) {
    setPanel(name);
    dialog.current?.showModal();
  }
  return (
    <div className="app">
      <main>
        <header>
          <Brand />
          <span className={live ? "online" : "offline"}>
            {live ? "Live sync" : "Reconnecting"}
          </span>
          <i />
          <button onClick={() => open("Activity")} aria-label="Activity">
            <Activity size={18} />
            <span>Activity</span>
          </button>
          <button
            className="icon"
            aria-label="Settings"
            title="Settings"
            onClick={() => open("Settings")}
          >
            <Settings2 />
          </button>
        </header>
        <section className={empty ? "empty" : "chat"}>
          {thread.data ? (
            <>
              {!empty && (
                <Conversation thread={thread.data} showTools={showTools} />
              )}
              <Composer empty={empty} open={open} enterSends={enterSends} />
            </>
          ) : (
            <div className="loading">
              {thread.isError ? (
                <button onClick={() => thread.refetch()}>
                  Can’t load the conversation. Retry
                </button>
              ) : (
                <LoaderCircle className="spin" />
              )}
            </div>
          )}
        </section>
      </main>
      <dialog
        ref={dialog}
        aria-label={panel}
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close();
        }}
      >
        <div className="modal">
          <div className="modal-title">
            {panel}
            <button
              className="icon"
              aria-label="Close"
              onClick={() => dialog.current?.close()}
            >
              <X />
            </button>
          </div>
          {panel === "Settings" && (
            <>
              <label>
                Send with Enter
                <input
                  type="checkbox"
                  checked={enterSends}
                  onChange={toggleEnter}
                />
              </label>
              <p>
                {enterSends
                  ? "Use Shift + Enter for a new line."
                  : "Use Ctrl or ⌘ + Enter to send."}
              </p>
              <label>
                Show tool calls
                <input
                  type="checkbox"
                  checked={showTools}
                  onChange={toggleTools}
                />
              </label>
            </>
          )}
          {panel === "Tools" && (
            <>
              <b>
                <Clock3 />
                get-time
              </b>
              <p>Returns the current date and time on the server.</p>
            </>
          )}
          {panel === "Activity" && (
            <>
              <label>
                Live sync
                <span className={live ? "online" : "offline"}>
                  {live ? "Connected" : "Reconnecting"}
                </span>
              </label>
              <label>
                Assistant<span>{thread.data?.status ?? "Loading…"}</span>
              </label>
              <h2>Tool calls</h2>
              {calls.length ? (
                calls.map((entry) => <ToolCall entry={entry} key={entry.id} />)
              ) : (
                <p>No tools used yet.</p>
              )}
            </>
          )}
        </div>
      </dialog>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <App />
  </QueryClientProvider>,
);
