import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Activity,
  Braces,
  FlaskConical,
  LoaderCircle,
  Monitor,
  MessageSquare,
  Settings2,
  X,
} from "lucide-react";
import { assistantKey, user, useAssistant, useDevices } from "./assistant.ts";
import { Conversation, ToolCall } from "./Conversation.tsx";
import { Composer } from "./Composer.tsx";
import "@fontsource-variable/dm-sans";
import "./style.css";

const Evaluations = lazy(() => import("./Evaluations.tsx"));
const CacheInspector = lazy(() =>
  import("./CacheInspector.tsx").then((m) => ({ default: m.CacheInspector })),
);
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

type Panel = "Activity" | "Settings";

function App() {
  const [technical, setTechnical] = useState(false);
  const { thread, live } = useAssistant(technical);
  const status = useDevices();
  const devices = status.isError ? [] : (status.data?.devices ?? []);
  useEffect(() => {
    // Attaching a driver changes the available tools without a chat revision.
    if (status.data)
      void queryClient.invalidateQueries({ queryKey: assistantKey });
  }, [status.data]);
  const tools = thread.data?.setup.tools ?? [];
  const deviceLabel =
    devices.length === 1 ? devices[0].name : `${devices.length} devices`;
  const empty =
    thread.data?.entries.length === 0 && !thread.data.raw?.items.length;
  const [showTools, toggleTools] = usePreference("showTools");
  const [enterSends, toggleEnter] = usePreference("enterSends");
  const [panel, setPanel] = useState<Panel>("Settings");
  const dialog = useRef<HTMLDialogElement>(null);
  const calls =
    thread.data?.entries
      .filter((entry) => entry.role === "tool")
      .slice(-3)
      .reverse() ?? [];
  function open(name: Panel) {
    setPanel(name);
    dialog.current?.showModal();
  }
  return (
    <div className="app">
      <main>
        <header>
          <Brand />
          <div
            className="view-switch"
            role="group"
            aria-label="Conversation view"
          >
            <button
              aria-pressed={!technical}
              onClick={() => setTechnical(false)}
            >
              <MessageSquare /> Chat
            </button>
            <button aria-pressed={technical} onClick={() => setTechnical(true)}>
              <Braces /> JSON
            </button>
          </div>
          <div className="actions">
            {!live && <span className="offline">Reconnecting</span>}
            {devices.length > 0 && (
              <button
                className="device-status"
                onClick={() => open("Activity")}
                aria-label={`${deviceLabel} connected. View activity`}
                title={`${deviceLabel} connected`}
              >
                <Monitor />
                <span>{deviceLabel}</span>
              </button>
            )}
            {user === null && (
              <a
                className="eval-link"
                href="/evals"
                aria-label="Evaluations"
                title="Evaluations"
              >
                <FlaskConical />
                <span>Evaluations</span>
              </a>
            )}
            <button
              onClick={() => open("Activity")}
              aria-label="Activity"
              title="Activity"
            >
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
          </div>
        </header>
        <section className={empty ? "empty" : "chat"}>
          {thread.data ? (
            <>
              {!empty &&
                (technical && !thread.data.raw ? (
                  <div className="loading">
                    <LoaderCircle className="spin" />
                  </div>
                ) : (
                  <Conversation
                    key={technical ? "technical" : "chat"}
                    thread={thread.data}
                    showTools={showTools}
                    technical={technical}
                  />
                ))}
              <Composer
                empty={empty}
                enterSends={enterSends}
                activeId={thread.data.activeId}
              />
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
          {panel === "Activity" && (
            <>
              <dl className="setup">
                <div>
                  <dt>Model</dt>
                  <dd>{thread.data?.setup.model ?? "—"}</dd>
                </div>
                <div>
                  <dt>Tools</dt>
                  <dd>
                    {tools.length > 1 ? (
                      <details className="catalog">
                        <summary>{tools.length} available</summary>
                        <div>
                          {tools.map((tool) => (
                            <code key={tool}>{tool}</code>
                          ))}
                        </div>
                      </details>
                    ) : (
                      (tools[0] ?? "—")
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Assistant</dt>
                  <dd className="status">
                    {thread.data?.status ?? "Loading…"}
                  </dd>
                </div>
                <div>
                  <dt>Live sync</dt>
                  <dd className={live ? "online" : "offline"}>
                    {live ? "Connected" : "Reconnecting"}
                  </dd>
                </div>
              </dl>
              <a
                href={"/cache" + window.location.search}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: "inherit" }}
              >
                Open cache inspector ↗
              </a>
              <h2>Connected devices</h2>
              {status.isError ? (
                <p>Device status unavailable.</p>
              ) : !status.data ? (
                <p>Checking devices…</p>
              ) : user ? (
                <p>Test users cannot use connected devices.</p>
              ) : !status.data.enabled ? (
                <p>
                  Set <code>CONNECTOR_TOKEN</code> and restart the API to enable
                  device connections.
                </p>
              ) : devices.length === 0 ? (
                <p>
                  Run <code>npm run connector</code> on your Mac to connect it.
                </p>
              ) : (
                devices.map((device) => (
                  <div className="device" key={device.id}>
                    <Monitor />
                    <div>
                      <strong>{device.name}</strong>
                      <p>
                        {device.platform} · {device.id}
                      </p>
                    </div>
                    <span>{device.tools.length} tools</span>
                  </div>
                ))
              )}

              {calls.length > 0 && (
                <>
                  <h2>Recent tool calls</h2>
                  {calls.map((entry) => (
                    <ToolCall entry={entry} key={entry.id} />
                  ))}
                </>
              )}
            </>
          )}
        </div>
      </dialog>
    </div>
  );
}
if (user) document.title = "Workflows · " + user;
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    {user === undefined ? (
      <p role="alert">
        Invalid user. Set one ?user=alice value with up to 64 letters, digits,
        underscores or hyphens, starting with a letter or digit.
      </p>
    ) : window.location.pathname === "/evals" ? (
      user !== null || window.self !== window.top ? (
        <p role="alert">Evaluations require the local owner view.</p>
      ) : (
        <Suspense fallback="Loading evaluations…">
          <Evaluations />
        </Suspense>
      )
    ) : window.location.pathname === "/cache" ? (
      <Suspense fallback="Loading inspector…">
        <CacheInspector />
      </Suspense>
    ) : (
      <App />
    )}
  </QueryClientProvider>,
);
