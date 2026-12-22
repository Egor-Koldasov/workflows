import { useEffect, useRef } from "react";
import { ChevronDown, LoaderCircle, Wrench } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Entry, Thread } from "../../server/src/contract.ts";

import { CopyText } from "./CopyText.tsx";
import { TechnicalView } from "./TechnicalView.tsx";

type ToolEntry = Extract<Entry, { role: "tool" }>;

function groupToolCalls(entries: Entry[]) {
  const rows: (Exclude<Entry, ToolEntry> | ToolEntry[])[] = [];
  for (const entry of entries) {
    const last = rows.at(-1);
    if (entry.role !== "tool") rows.push(entry);
    else if (Array.isArray(last)) last.push(entry);
    else rows.push([entry]);
  }
  return rows;
}

function ToolGroup({ calls }: { calls: ToolEntry[] }) {
  if (calls.length === 1) return <ToolCall entry={calls[0]} />;
  return (
    <details className="tool tool-group">
      <summary>
        <Wrench />
        {calls.length} tool calls
        <ChevronDown />
      </summary>
      {calls.map((call) => (
        <ToolCall key={call.id} entry={call} />
      ))}
    </details>
  );
}

export function ToolCall({ entry }: { entry: ToolEntry }) {
  return (
    <details className="tool">
      <summary>
        <Wrench />
        {entry.name}
        <ChevronDown />
      </summary>
      <div>
        Input<pre>{entry.input}</pre>Output
        <pre>{entry.output ?? "Waiting for result…"}</pre>
      </div>
    </details>
  );
}

export function Conversation({
  thread,
  showTools,
  technical,
}: {
  thread: Thread;
  showTools: boolean;
  technical: boolean;
}) {
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    if (following.current && log.current)
      log.current.scrollTop = log.current.scrollHeight;
  }, [thread.revision, showTools]);
  return (
    <div
      className="history"
      ref={log}
      role="log"
      aria-label="Messages"
      onScroll={(event) => {
        const el = event.currentTarget;
        following.current =
          el.scrollHeight - el.scrollTop - el.clientHeight < 100;
      }}
    >
      <div className={technical ? "column technical" : "column"}>
        {technical && thread.raw ? (
          <TechnicalView raw={thread.raw} />
        ) : (
          groupToolCalls(thread.entries).map((entry) => {
            if (Array.isArray(entry))
              return showTools && <ToolGroup key={entry[0].id} calls={entry} />;
            if (entry.role === "user")
              return (
                <div key={entry.id} className="user">
                  {entry.text}
                  {entry.queued && <small>Queued</small>}
                </div>
              );
            return (
              <article key={entry.id} aria-label="Assistant response">
                <Markdown
                  skipHtml
                  remarkPlugins={[remarkGfm]}
                  components={{
                    img: () => null,
                    table: ({ children }) => (
                      <div
                        className="answer-table"
                        role="region"
                        aria-label="Response table"
                        tabIndex={0}
                      >
                        <table>{children}</table>
                      </div>
                    ),
                    th: ({ children, style }) => (
                      <th scope="col" style={style}>
                        {children}
                      </th>
                    ),
                    a: (props) => (
                      <a {...props} target="_blank" rel="noreferrer" />
                    ),
                  }}
                >
                  {entry.text}
                </Markdown>
                <CopyText value={entry.text} />
              </article>
            );
          })
        )}
        {thread.status === "running" && (
          <div className="thinking">
            <LoaderCircle className="spin" />
            Thinking…
          </div>
        )}
        {thread.status === "stopped" && (
          <div className="thinking">
            Stopped. Actions already sent may have completed.
          </div>
        )}
        {thread.status === "failed" && (
          <p role="alert">
            {thread.problem ??
              "Couldn’t finish this response. Your message was saved. Check the server and send a follow-up to continue."}
          </p>
        )}
      </div>
    </div>
  );
}
