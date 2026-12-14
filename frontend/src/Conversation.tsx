import { useEffect, useRef } from "react";
import { ChevronDown, LoaderCircle, Wrench } from "lucide-react";
import Markdown from "react-markdown";
import type { Entry, Thread } from "../../server/src/contract.ts";

import { CopyText } from "./CopyText.tsx";
import { TechnicalView } from "./TechnicalView.tsx";

export function ToolCall({
  entry,
}: {
  entry: Extract<Entry, { role: "tool" }>;
}) {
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
          thread.entries.map((entry) => {
            if (entry.role === "tool")
              return showTools && <ToolCall key={entry.id} entry={entry} />;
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
                  components={{
                    img: () => null,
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
        {thread.status === "failed" && (
          <p role="alert">
            Couldn’t finish this response. Your message was saved. Check the
            server and send a follow-up to continue.
          </p>
        )}
      </div>
    </div>
  );
}
