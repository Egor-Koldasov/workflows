import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ArrowDownToLine,
  ChevronRight,
  ChevronDown,
  RefreshCw,
  Search,
  Equal,
  Plus,
  Minus,
  Diff,
  History,
  PanelLeft,
} from "lucide-react";
import type { Attempt } from "../../server/src/cache.ts";
import {
  selection,
  ratio,
  compare,
  difference,
  highlight,
  json,
  snippet,
  title,
  type Item,
  type Pair,
  type RequestBody,
} from "./cacheDiff.ts";
import { user } from "./assistant.ts";
import "./cache.css";

type Page = { entries: Attempt[]; next: string | null };
const count = (n: number | null) =>
  n == null ? "—" : n.toLocaleString("en-US");
const time = (t: number) =>
  new Date(t).toLocaleTimeString(undefined, { hourCycle: "h23" });
const date = (t: number) =>
  new Date(t).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
const label = (a: Attempt) =>
  date(a.time) + " · " + time(a.time) + " · " + a.id.slice(0, 7);
function rate(a: Attempt) {
  const r = ratio(a);
  if (r === null) return "—";
  return r > 0 && r < 0.1
    ? "<0.1%"
    : r < 100 && r > 99.9
      ? ">99.9%"
      : Number(r.toFixed(1)) + "%";
}
function issue(a: Attempt) {
  if (a.incomplete) return "Incomplete trace";
  if (a.status >= 400) return "HTTP " + a.status;
  if (!a.status) return "No response recorded";
  if (a.outcome === "response.failed") return "Provider failed";
  if (a.outcome === "response.incomplete") return "Provider incomplete";
  if (!a.outcome) return "No terminal event";
  if (a.cached == null) return "Usage unavailable";
  return "";
}
async function read<T>(
  params: Record<string, string>,
  signal: AbortSignal,
): Promise<T> {
  const q = new URLSearchParams(params);
  if (user) q.set("user", user);
  const res = await fetch("/api/cache?" + q, {
    signal,
    cache: "no-store",
    headers: { "X-Workflows-Inspector": "1" },
  });
  if (!res.ok) throw Error("Trace query failed");
  return res.json();
}

function useBody(a?: Attempt) {
  return useQuery({
    queryKey: ["cache-input", user, a?.id],
    enabled: !!a?.hasInput,
    queryFn: ({ signal }) =>
      read<{ request: RequestBody | null }>({ attempt: a!.id }, signal),
    staleTime: 30000,
    gcTime: 30000,
    refetchOnWindowFocus: false,
  });
}

function Usage({ a }: { a?: Attempt }) {
  if (!a) return <div className="ci-usage muted">No previous request</div>;
  return (
    <div className="ci-usage">
      <div className="ci-inline">
        <strong>{rate(a)}</strong>
        <span>cache hit</span>
        <span className="ci-model">{a.model}</span>
      </div>
      <div className="ci-bar">
        <i style={{ width: (ratio(a) ?? 0) + "%" }} />
      </div>
      <div className="ci-inline">
        <span>{count(a.cached)} cached</span>
        <span>{count(a.input)} input tokens</span>
      </div>
      {issue(a) && <div className="warning">{issue(a)}</div>}
      <details>
        <summary>Trace details</summary>
        <dl>
          {Object.entries({
            Attempt: a.id,
            Trace: a.trace,
            Turn: a.turn,
            Time: new Date(a.time).toISOString(),
            Purpose: a.purpose,
            HTTP: a.status || "Unknown",
          }).map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}

function Code({ value, other }: { value: string; other?: string }) {
  const [all, setAll] = useState(false);
  const { start, end } =
    other === undefined ? { start: 0, end: 0 } : highlight(value, other);
  const from = all ? 0 : Math.max(0, start - 230);
  const to = all ? value.length : Math.min(value.length, start + 1200);
  const boundary = value.length - end;
  return (
    <div className="ci-code">
      <pre>
        {from > 0 && "…"}
        {value.slice(from, start)}
        {other === undefined ? (
          value.slice(start, to)
        ) : (
          <mark>{value.slice(start, Math.min(to, boundary)) || "∅"}</mark>
        )}
        {value.slice(boundary, to)}
        {to < value.length && "…"}
      </pre>
      {(all || from > 0 || to < value.length) && (
        <button onClick={() => setAll(!all)}>
          {all
            ? "Show excerpt"
            : "Show full JSON · " + count(value.length) + " chars"}
        </button>
      )}
    </div>
  );
}
function Row({
  pair,
  expanded,
  single = false,
}: {
  pair: Pair;
  expanded: boolean;
  single?: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  const { left, right, index, equal } = pair;
  const settings = index === -1;
  const renderCell = (item: Item | undefined, side: string) => (
    <span className={"ci-cell " + side}>
      {item ? (
        <>
          <span className="ci-type">
            {!equal &&
              !single &&
              (side === "old" ? <Minus size={14} /> : <Plus size={14} />)}
            {settings ? "Request settings" : title(item)}
          </span>
          <span className="ci-snippet">
            {settings ? Object.keys(item).join(", ") : snippet(item)}
          </span>
        </>
      ) : (
        <span className="muted">—</span>
      )}
    </span>
  );
  const a = open && left ? json(left) : undefined,
    b = open && right ? json(right) : undefined;
  return (
    <div className={"ci-row " + (!equal && !single ? "delta" : "")}>
      <button
        className="ci-columns"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="ci-number">
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {settings ? "" : index}
        </span>
        {!single && renderCell(left, "old")}
        {renderCell(right, "new")}
      </button>
      {open && (
        <div className="ci-columns">
          <span />
          {!single && (
            <div className="old">
              {a && <Code value={a} other={equal ? undefined : (b ?? "")} />}
            </div>
          )}
          <div className="new">
            {b && (
              <Code value={b} other={single || equal ? undefined : (a ?? "")} />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Comparison({
  left,
  right,
}: {
  left?: RequestBody;
  right: RequestBody;
}) {
  const [unfold, setUnfold] = useState(false);
  const [tab, setTab] = useState<"items" | "raw">("items");
  const { prefix, rows, path, state, settings } = useMemo(
    () => compare(left ?? right, right),
    [left, right],
  );
  const folded = left && !unfold && prefix > 5;
  const jump = () => {
    setTab("items");
    requestAnimationFrame(() =>
      document.getElementById("ci-first")?.scrollIntoView({ block: "start" }),
    );
  };
  return (
    <div className={"ci-comparison " + (left ? "" : "single")}>
      <div className="ci-toolbar">
        <div className="ci-tabs">
          {(["items", "raw"] as const).map((t) => (
            <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
              {t === "items" ? "Input" : "JSON"}
            </button>
          ))}
        </div>
        {left && (
          <>
            <span className="ci-state">{state}</span>
            <span className="muted">
              {prefix} of {rows.length} items in common prefix
            </span>
            {path && (
              <button className="ci-jump" onClick={jump}>
                First difference <ArrowDownToLine size={14} />
              </button>
            )}
          </>
        )}
      </div>
      {left && (
        <div
          className="ci-track"
          title="Light gray · shared prefix / Amber · changed / Green · appended / Red · removed / Dark gray · equal after divergence"
          aria-hidden
        >
          {rows.map((r) => (
            <i
              key={r.index}
              className={
                r.index < prefix
                  ? "match"
                  : r.equal
                    ? "later"
                    : r.left && r.right
                      ? "changed"
                      : r.left
                        ? "removed"
                        : "added"
              }
            />
          ))}
        </div>
      )}
      {left && !settings.equal && (
        <div className="ci-notice">
          Settings differ at{" "}
          {difference(settings.left, settings.right, "request")}
        </div>
      )}
      <div className="ci-scroll" key={tab}>
        {tab === "raw" ? (
          <div className="ci-columns ci-raw">
            <span />
            {left && <Code value={json(left)} />}
            <Code value={json(right)} />
          </div>
        ) : (
          <>
            <Row pair={settings} expanded={!settings.equal} single={!left} />
            {rows.map((r) =>
              folded && r.index >= 1 && r.index < prefix - 2 ? (
                r.index === 1 ? (
                  <button
                    key="fold"
                    className="ci-fold"
                    onClick={() => setUnfold(true)}
                  >
                    <Equal size={15} /> Show {prefix - 3} identical items
                  </button>
                ) : null
              ) : (
                <div key={r.index}>
                  {left && r.index === prefix && (
                    <div className="ci-boundary" id="ci-first">
                      <Diff size={15} />
                      First difference <code>{path}</code>
                    </div>
                  )}
                  <Row
                    pair={r}
                    expanded={!!left && r.index === prefix}
                    single={!left}
                  />
                </div>
              ),
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Inspect({
  current,
  base,
  attempts,
  compareId,
  choose,
}: {
  current: Attempt;
  base?: Attempt;
  attempts: Attempt[];
  compareId: string;
  choose: (id: string) => void;
}) {
  const a = useBody(base),
    b = useBody(current);
  const left = a.data?.request,
    right = b.data?.request;
  const loading = b.isLoading || a.isLoading;
  return (
    <section className="ci-detail">
      <div className="ci-heads">
        <div>
          <label htmlFor="ci-compare">Compare with</label>
          <select
            id="ci-compare"
            value={compareId}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">
              Previous request
              {!compareId && base ? " · " + time(base.time) : ""}
            </option>
            {attempts
              .filter((a) => a.id !== current.id)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {label(a)} · {a.preview.slice(0, 55)}
                </option>
              ))}
          </select>
          <Usage a={base} />
        </div>
        <div>
          <div className="ci-caption">Selected request</div>
          <div className="ci-current">{label(current)}</div>
          <Usage a={current} />
        </div>
      </div>
      {loading ? (
        <p className="ci-empty">Reading recorded inputs…</p>
      ) : b.isError ? (
        <div className="ci-empty" role="alert">
          Cannot read input.{" "}
          <button
            onClick={() => {
              if (b.isError) void b.refetch();
            }}
          >
            Retry
          </button>
        </div>
      ) : !right || !Array.isArray(right.input) ? (
        <p className="ci-empty">
          Selected input is missing, incomplete or unsupported.
        </p>
      ) : (
        <>
          {base && !Array.isArray(left?.input) && (
            <div className="ci-notice" role="alert">
              Comparison input unavailable. Showing the selected request only.
              {a.isError && (
                <button onClick={() => void a.refetch()}>
                  Retry comparison
                </button>
              )}
            </div>
          )}
          <Comparison
            key={current.id + (base?.id ?? "")}
            left={Array.isArray(left?.input) ? left : undefined}
            right={right}
          />
        </>
      )}
    </section>
  );
}

export function CacheInspector() {
  const [chosen, setChosen] = useState(""),
    [compareId, choose] = useState(""),
    [search, filter] = useState("");
  const [drawer, show] = useState(false);
  const list = useInfiniteQuery({
    queryKey: ["cache", user],
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) =>
      read<Page>(pageParam ? { before: pageParam } : {}, signal),
    getNextPageParam: (page) => page.next,
    refetchOnWindowFocus: false,
  });
  const attempts = list.data?.pages.flatMap((p) => p.entries) ?? [];
  const { current, base, missing, needsOlder } = selection(
    attempts,
    chosen,
    compareId,
  );
  const moreNeeded = needsOlder && list.hasNextPage;
  useEffect(() => {
    if (moreNeeded && !list.isFetching && !list.isError)
      void list.fetchNextPage();
  }, [moreNeeded, list.isFetching, list.isError, list.fetchNextPage]);
  useEffect(() => {
    document.title = "Cache inspector · Workflows";
  }, []);
  const visible = attempts.filter((a) =>
    [
      a.preview,
      a.turn,
      a.id,
      a.trace,
      a.model,
      a.purpose,
      a.afterTool,
      time(a.time),
    ]
      .join(" ")
      .toLowerCase()
      .includes(search.toLowerCase()),
  );
  const link = user ? "?user=" + encodeURIComponent(user) : "";
  return (
    <div className="ci">
      <div className="ci-top">
        <button
          className="ci-toggle"
          aria-label="Toggle requests"
          aria-expanded={drawer}
          onClick={() => show(!drawer)}
        >
          <PanelLeft />
        </button>
        <a href={"/" + link}>
          <img src="/icon.svg" alt="" width="25" />
          Workflows
        </a>
        <span>/</span>
        <h1>Cache inspector</h1>
        <div className="ci-fresh">
          {list.dataUpdatedAt > 0 && "Updated " + time(list.dataUpdatedAt)}
        </div>
        <button
          className="ci-refresh"
          disabled={list.isFetching}
          onClick={() => void list.refetch()}
          aria-label="Refresh requests"
        >
          <RefreshCw size={15} />
          <span>{list.isFetching ? "Loading…" : "Refresh"}</span>
        </button>
      </div>
      {list.isError && (
        <div className="ci-notice" role="alert">
          Couldn’t refresh traces. Check Homelab ClickHouse and the telemetry
          reader. {list.data && "Showing previous results."}
        </div>
      )}
      <div className={"ci-body " + (drawer ? "opened" : "")}>
        <aside className="ci-list">
          <div className="ci-list-title">
            <History />
            Requests{" "}
            <span>
              {attempts.length}
              {list.hasNextPage ? "+" : ""}
            </span>
          </div>
          <label className="ci-search">
            <Search />
            <input
              type="search"
              placeholder="Search messages or IDs"
              aria-label="Search requests"
              value={search}
              onChange={(e) => filter(e.target.value)}
            />
          </label>
          <div className="ci-list-body">
            {visible.map((a, i) => (
              <div key={a.id}>
                {(!i || date(a.time) !== date(visible[i - 1].time)) && (
                  <div className="ci-day">
                    {date(a.time)} <span>Cache hit</span>
                  </div>
                )}
                <button
                  className="ci-entry"
                  aria-pressed={current?.id === a.id}
                  onClick={() => {
                    setChosen(a.id);
                    choose("");
                    show(false);
                  }}
                >
                  <span className="ci-inline">
                    <time>{time(a.time)}</time>
                    <span className="ci-kind" title={a.afterTool}>
                      {a.afterTool ? "After " + a.afterTool : a.purpose}
                    </span>
                    <strong className={a.cached ? "positive" : ""}>
                      {rate(a)}
                    </strong>
                  </span>
                  <span className="ci-preview">
                    {a.preview || "No user text recorded"}
                  </span>
                  <span className="ci-inline muted">
                    <span>{count(a.input)} tokens</span>
                    <span>{issue(a) || a.id.slice(0, 7)}</span>
                  </span>
                </button>
              </div>
            ))}
            {!visible.length && (
              <p className="ci-empty">
                {list.isLoading
                  ? "Reading traces…"
                  : list.isError
                    ? "Traces unavailable"
                    : search
                      ? "No matching requests"
                      : "No traces recorded"}
              </p>
            )}
            {list.hasNextPage && (
              <button
                className="ci-fold"
                disabled={list.isFetching}
                onClick={() => void list.fetchNextPage()}
              >
                Load older requests
              </button>
            )}
          </div>
        </aside>
        {missing ? (
          <div className="ci-empty">
            {moreNeeded && !list.isError
              ? "Finding selected requests…"
              : "Selected request or comparison unavailable."}
            <button
              onClick={() => {
                setChosen("");
                choose("");
              }}
            >
              Show latest
            </button>
          </div>
        ) : current ? (
          <Inspect
            current={current}
            base={base}
            attempts={attempts}
            compareId={compareId}
            choose={(id) => {
              setChosen(current.id);
              choose(id);
            }}
          />
        ) : (
          <p className="ci-empty">
            {list.isLoading
              ? "Reading traces…"
              : list.isError
                ? "Trace reader unavailable"
                : "No Workflows requests recorded yet."}
          </p>
        )}
      </div>
      <div className="ci-foot">
        Cache hits come from provider usage. Prefix matches compare redacted
        input items in order. <span>— Unreported</span>
      </div>
    </div>
  );
}
