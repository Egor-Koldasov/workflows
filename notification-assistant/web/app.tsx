import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import Markdown from "react-markdown";
import {
  Activity,
  ArrowUp,
  Bell,
  BellRing,
  Check,
  ChevronRight,
  CircleAlert,
  KeyRound,
  MessageSquare,
  Settings2,
  X,
  LoaderCircle,
  ArrowDown,
  Radio,
  EyeOff,
} from "lucide-react";

type Alert = { text: string; at: number; ack?: number };
type Turn = {
  _id: string;
  seq: number;
  source: string;
  at: number;
  text: string;
  answer?: string;
  state: string;
  tools?: string[];
  attention?: Alert;
  error?: string;
};
type State = {
  turns: Turn[];
  alerts: { _id: string; attention: Alert }[];
  settings: {
    openai: boolean;
    linear: boolean;
    enabled: boolean;
    model: string;
  };
  integration: string;
  codeMode: boolean;
  error: string;
};
async function api(path: string, data?: unknown) {
  const r = await fetch("/api/" + path, {
    headers: { "X-Assistant": "1", "Content-Type": "application/json" },
    method: data ? "POST" : "GET",
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(7000),
  });
  if (!r.ok) throw Error("Request failed");
  return r.json();
}
function time(at: number) {
  return new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
const canNotify = () => typeof Notification !== "undefined";
function Settings({
  state,
  close,
  refresh,
}: {
  state: State;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const s = state.settings;
  const [enabled, toggle] = useState(s.enabled);
  const [linear, key] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [permission, setPermission] = useState(
    canNotify() ? Notification.permission : "unsupported",
  );
  useEffect(() => {
    ref.current!.showModal();
  }, []);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    try {
      const update: Record<string, unknown> = {
        enabled,
        model: form.get("model"),
      };
      for (const field of ["openai", "linear"]) {
        if (form.get("remove-" + field)) update[field] = "";
        else if (form.get(field)) update[field] = form.get(field);
      }
      await api("settings", update);
      await refresh();
      ref.current?.close();
    } catch {
      setError("Couldn’t save. Check your connection and fields.");
      setBusy(false);
    }
  }
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="settings-heading">
      <form onSubmit={save}>
        <div className="heading">
          <h2 id="settings-heading">Settings</h2>
          <button
            type="button"
            aria-label="Close settings"
            onClick={() => ref.current?.close()}
          >
            <X />
          </button>
        </div>
        <section>
          <h3>OpenAI</h3>
          <p>Chat and new events go to this model. Keys stay on the server.</p>
          <label>
            API key
            <input
              name="openai"
              type="password"
              autoComplete="new-password"
              placeholder={s.openai ? "Saved · enter to replace" : "sk-…"}
              maxLength={512}
            />
          </label>
          {s.openai && (
            <label className="inline">
              <input name="remove-openai" type="checkbox" />
              Remove saved key
            </label>
          )}
          <label>
            Model
            <input
              name="model"
              required
              pattern="[A-Za-z0-9_.\-]{1,100}"
              defaultValue={s.model}
            />
          </label>
        </section>
        <section>
          <div className="heading">
            <h3>Linear</h3>
            <button
              type="button"
              role="switch"
              aria-label="Linear personal notifications"
              aria-checked={enabled}
              disabled={!s.linear && !linear}
              onClick={() => toggle(!enabled)}
            >
              <span />
            </button>
          </div>
          <p>
            Watch new personal notifications. Important ones can trigger an
            alert. No account changes.
          </p>
          <label>
            Personal API key
            <input
              type="password"
              name="linear"
              maxLength={512}
              autoComplete="new-password"
              value={linear}
              onChange={(e) => {
                key(e.target.value);
                if (!s.linear && !e.target.value) toggle(false);
              }}
              placeholder={s.linear ? "Saved · enter to replace" : "lin_api_…"}
            />
          </label>
          {s.linear && (
            <label className="inline">
              <input name="remove-linear" type="checkbox" />
              Remove saved key and turn off
            </label>
          )}
          <div className="hint">
            {enabled !== s.enabled
              ? enabled
                ? "Will turn on when you save"
                : "Will turn off when you save"
              : "Current status · " + state.integration}
          </div>
        </section>
        <section>
          <div className="heading">
            <h3>Browser notifications</h3>
            {permission === "default" ? (
              <button
                className="solid"
                type="button"
                onClick={async () =>
                  setPermission(await Notification.requestPermission())
                }
              >
                Allow
              </button>
            ) : (
              <span>
                {permission === "granted"
                  ? "Allowed"
                  : permission === "denied"
                    ? "Blocked"
                    : "Unavailable"}
              </span>
            )}
          </div>
          <p>
            Alerts appear while this page is open. Manage permissions in your
            browser.
          </p>
        </section>
        {error && <p role="alert">{error}</p>}
        <footer>
          <span>Code mode · {state.codeMode ? "On" : "Off"}</span>
          <button className="solid" disabled={busy}>
            Save changes
          </button>
        </footer>
      </form>
    </dialog>
  );
}
function Entry({ turn: t, activity }: { turn: Turn; activity: boolean }) {
  const user = t.source === "user";
  return (
    <article className={activity ? "event" : "exchange"}>
      {activity && (
        <div className="eventMeta">
          <span>
            {user ? <MessageSquare /> : <Radio />}
            {user ? "Chat" : t.source}
          </span>
          <time>{time(t.at)}</time>
        </div>
      )}
      {(activity || user) && (
        <div className={activity ? "raw" : "bubble"}>{t.text}</div>
      )}
      {!activity && !user && (
        <div className="eventMeta">
          <span>
            <Radio />
            {t.source}
          </span>
          <time>{time(t.at)}</time>
        </div>
      )}
      {activity && t.tools?.length ? <code>{t.tools.join(" → ")}</code> : null}
      {activity && t.attention && (
        <div className="attentionLine">
          <Bell />
          {t.attention.text} · {t.attention.ack ? "Acknowledged" : "Pending"}
        </div>
      )}
      {t.answer && (
        <div className="answer">
          <Markdown
            components={{
              img: () => null,
              a: (props) => (
                <a href={props.href} target="_blank" rel="noopener noreferrer">
                  {props.children}
                </a>
              ),
            }}
          >
            {t.answer}
          </Markdown>
        </div>
      )}
      {t.error && (
        <p role="alert">
          <CircleAlert />
          {t.error}
        </p>
      )}
      {["pending", "running"].includes(t.state) ? (
        <div className="hint">
          {t.state === "running" ? (
            <>
              <LoaderCircle className="spin" />
              Working…
            </>
          ) : (
            "Queued"
          )}
        </div>
      ) : (
        activity && (
          <div className="hint">
            {t.answer ? "Replied" : t.error ? "Failed" : "No chat reply"}
          </div>
        )
      )}
    </article>
  );
}
function App() {
  const [state, set] = useState<State>();
  const [offline, disconnected] = useState(false);
  const [editing, edit] = useState(false);
  const [activity, view] = useState(false);
  const [text, type] = useState("");
  const [sending, send] = useState(false);
  const [error, warn] = useState("");
  const [more, setMore] = useState(false);
  const [loading, load] = useState(false);
  const [above, away] = useState(false);
  const history = useRef(new Map<number, Turn>());
  const reading = useRef(false);
  const follow = useRef(true);
  const notices = useRef(new Map<string, Notification>());
  const scroller = useRef<HTMLElement>(null);
  const draft = useRef(crypto.randomUUID());
  const input = useRef<HTMLTextAreaElement>(null);
  async function refresh() {
    if (reading.current) return;
    reading.current = true;
    try {
      const next: State = await api("state");
      for (const row of next.turns) history.current.set(row.seq, row);
      if (next.turns.length < 50) setMore(false);
      else if (history.current.size === 50) setMore(true);
      set({
        ...next,
        turns: [...history.current.values()].sort((a, b) => a.seq - b.seq),
      });
      disconnected(false);
    } catch {
      disconnected(true);
    } finally {
      reading.current = false;
    }
  }
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 2500);
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const alerts = state?.alerts ?? [];
  useEffect(() => {
    document.title =
      (alerts.length ? "(" + alerts.length + ") " : "") + "Assistant";
    for (const [id, n] of notices.current)
      if (!alerts.some((a) => a._id === id)) {
        n.close();
        notices.current.delete(id);
      }
    if (canNotify() && Notification.permission === "granted") {
      for (const a of alerts.slice(0, 1)) {
        if (notices.current.has(a._id)) continue;
        try {
          const n = new Notification("Assistant needs your attention", {
            body: a.attention.text,
            tag: a._id,
          });
          n.onclick = () => window.focus();
          notices.current.set(a._id, n);
        } catch {
          /* Browser supports foreground alerts only. */
        }
      }
    }
  }, [state]);
  function bottom() {
    const el = scroller.current!;
    el.scrollTop = el.scrollHeight;
    follow.current = true;
    away(false);
  }
  useEffect(() => {
    if (follow.current) bottom();
  }, [state, activity]);
  async function earlier() {
    const el = scroller.current!;
    load(true);
    try {
      const old: Turn[] = await api("history?before=" + state!.turns[0].seq);
      for (const t of old) history.current.set(t.seq, t);
      const y = el.scrollHeight;
      setMore(old.length === 50);
      follow.current = false;
      set((s) => ({
        ...s!,
        turns: [...history.current.values()].sort((a, b) => a.seq - b.seq),
      }));
      requestAnimationFrame(() => {
        el.scrollTop += el.scrollHeight - y;
      });
    } catch {
      warn("Couldn’t load earlier activity.");
    } finally {
      load(false);
    }
  }
  async function submit() {
    if (!text.trim() || sending) return;
    send(true);
    warn("");
    try {
      await api("chat", { text, id: draft.current });
      draft.current = crypto.randomUUID();
      type("");
      view(false);
      follow.current = true;
      await refresh();
    } catch {
      warn("Send failed. Retry to check delivery.");
    } finally {
      send(false);
      input.current?.focus();
    }
  }
  const show =
    state?.turns.filter(
      (t) => activity || t.source === "user" || t.answer || t.error,
    ) ?? [];
  const connected = state && !offline;
  const open = () => edit(true);
  return (
    <>
      <header>
        <div className="brand">
          <img alt="" src="/icon.svg" />
          Assistant
        </div>
        <nav aria-label="View">
          {["Chat", "Activity"].map((name, i) => (
            <button
              key={name}
              aria-pressed={activity === !!i}
              onClick={() => {
                view(!!i);
                follow.current = true;
              }}
            >
              {i ? <Activity /> : <MessageSquare />}
              {name}
            </button>
          ))}
        </nav>
        <div className="status">
          <span
            role="status"
            className={offline ? "warn" : connected ? "online" : ""}
          >
            <i />
            {offline ? "Offline" : connected ? "Connected" : "Connecting"}
          </span>
          <button
            aria-label="Settings"
            title="Settings"
            disabled={!state}
            onClick={open}
          >
            <Settings2 />
          </button>
        </div>
      </header>
      <div className="notices" aria-live="polite">
        {offline && (
          <p role="alert">
            Connection lost. Retrying… {state && "Showing saved activity."}
          </p>
        )}
        {error && (
          <p role="alert">
            {error}
            <button onClick={() => warn("")} aria-label="Dismiss error">
              <X />
            </button>
          </p>
        )}
        {alerts.length > 0 && (
          <div className="alert">
            <BellRing />
            <div>
              <strong>
                Needs attention{alerts.length > 1 ? " · " + alerts.length : ""}
              </strong>
              <p>{alerts[0].attention.text}</p>
            </div>
            <button
              className="solid"
              onClick={async () => {
                try {
                  await api("ack", { id: alerts[0]._id });
                  await refresh();
                } catch {
                  warn("Couldn’t acknowledge alert.");
                }
              }}
            >
              <Check />
              Got it
            </button>
          </div>
        )}
      </div>
      <main
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 70;
          away(!follow.current);
        }}
      >
        {state && (
          <div className={"column " + (!show.length ? "empty" : "")}>
            {more && (
              <button className="earlier" disabled={loading} onClick={earlier}>
                Load earlier activity
              </button>
            )}
            {activity && (
              <div className="heading activityHead">
                <h2>Activity</h2>
                <button onClick={open}>
                  Linear · {state.integration}
                  <ChevronRight />
                </button>
              </div>
            )}
            {!show.length &&
              (activity ? (
                <div className="welcome">
                  <Activity />
                  <h2>No activity yet</h2>
                  <p>
                    Messages, notifications and tool calls will appear here.
                  </p>
                </div>
              ) : (
                <div className="welcome">
                  <div className="mark">
                    <Bell />
                  </div>
                  <h1>
                    {state.settings.openai
                      ? "What should I watch for?"
                      : "Set up your assistant"}
                  </h1>
                  <p>
                    {state.settings.openai
                      ? "Tell me what matters. I’ll flag it here when it needs your attention."
                      : "Connect a model to start chatting. Add Linear to hear about new notifications that need your attention."}
                  </p>
                  <div className="setup">
                    <button onClick={open}>
                      <KeyRound />
                      OpenAI
                      <span>
                        {state.settings.openai
                          ? state.settings.model
                          : "Add API key"}
                      </span>
                      <ChevronRight />
                    </button>
                    <button onClick={open}>
                      <Radio />
                      Linear inbox
                      <span>
                        {state.settings.linear ? state.integration : "Connect"}
                      </span>
                      <ChevronRight />
                    </button>
                  </div>
                </div>
              ))}
            {show.map((t) => (
              <Entry key={t._id} turn={t} activity={activity} />
            ))}
          </div>
        )}
      </main>
      <div className="dock">
        {above && (
          <button
            className="down solid"
            onClick={bottom}
            aria-label="Jump to latest"
          >
            <ArrowDown />
          </button>
        )}
        {!activity && (
          <>
            {state && !state.settings.openai && state.turns.length > 0 && (
              <button className="warning" onClick={open}>
                <KeyRound />
                Add an OpenAI key to process the queue
                <ChevronRight />
              </button>
            )}
            {state?.settings.enabled &&
              /fail|retry|offline/i.test(state.integration) && (
                <button className="warning" onClick={open}>
                  <EyeOff />
                  {state.integration}
                  <ChevronRight />
                </button>
              )}
            <div className="composer">
              <textarea
                rows={1}
                ref={input}
                value={text}
                placeholder="Ask anything…"
                aria-label="Message"
                readOnly={sending}
                maxLength={12000}
                onChange={(e) => {
                  type(e.currentTarget.value);
                  draft.current = crypto.randomUUID();
                }}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              <button
                className="solid"
                title="Send"
                aria-label="Send"
                disabled={!text.trim() || sending || !connected}
                onClick={submit}
              >
                <ArrowUp />
              </button>
            </div>
          </>
        )}
      </div>
      {editing && state && (
        <Settings state={state} refresh={refresh} close={() => edit(false)} />
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
