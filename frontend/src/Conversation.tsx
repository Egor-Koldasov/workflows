import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Copy, LoaderCircle, Wrench } from "lucide-react";
import Markdown from "react-markdown";
import type { Entry, Thread } from "../../server/src/contract.ts";

function CopyText({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="icon copy"
      aria-label="Copy answer"
      title="Copy answer"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
        } catch {
          return;
        }
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check /> : <Copy />}
    </button>
  );
}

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
}: {
  thread: Thread;
  showTools: boolean;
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
      <div className="column">
        {thread.entries.map((entry) => {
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
        })}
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
