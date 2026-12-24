import { ChevronDown, ExternalLink } from "lucide-react";
import { useState } from "react";
import type { Sample, Result } from "../../server/evals/records.ts";
import { CopyText } from "./CopyText.tsx";
import "./evidence.css";

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const count = (n?: number) => (n == null ? "—" : number.format(n));

function Identifier({ label, value }: { label: string; value: string }) {
  return (
    <div className="evi-id">
      <span>{label}</span>
      <code>{value}</code>
      <CopyText value={value} label={`Copy ${label}`} />
    </div>
  );
}

// Avoid formatting or mounting large prompts, images and journals until opened.
function Payload({ label, data }: { label: string; data: unknown }) {
  const [open, setOpen] = useState(false);
  const json = open ? JSON.stringify(data, null, 2) : "";
  return (
    <details
      className="evi-payload"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {label}
        <ChevronDown size={14} />
      </summary>
      {open && (
        <div className="evi-json">
          <CopyText value={json} label={`Copy ${label} JSON`} />
          <pre tabIndex={0} aria-label={label}>
            {json}
          </pre>
        </div>
      )}
    </details>
  );
}

function Attempt({ a }: { a: Sample["attempts"][number] }) {
  const failed =
    a.error ||
    a.outcome === "response.failed" ||
    a.outcome === "response.incomplete";
  return (
    <details className="evi-row">
      <summary className="evi-columns">
        <span className="evi-step">
          Step {a.step} · {a.purpose}
          {a.retry > 0 && ` · retry ${a.retry}`}
          <span className={failed ? "evi-error" : "evi-note"}>
            {a.http != null && `HTTP ${a.http} · `}
            {a.outcome?.replace(/^response\./, "") ??
              (a.error ? "failed" : "no outcome")}
          </span>
        </span>
        <span>
          <small>Time</small>
          {count(a.ms)} ms
        </span>
        <span>
          <small>Input</small>
          {count(a.input)}
        </span>
        <span>
          <small>Output</small>
          {count(a.output)}
        </span>
        <span>
          <small>Cache read</small>
          {count(a.cached)}
        </span>
        <span>
          <small>Cache write</small>
          {count(a.written)}
        </span>
        <ChevronDown size={14} />
      </summary>
      <div className="evi-inset">
        {a.error && <p className="evi-error">{a.error}</p>}
        {a.request ? (
          <Payload label="Model request" data={a.request} />
        ) : (
          <p>Request unavailable</p>
        )}
        {a.response != null ? (
          <Payload label="Model response" data={a.response} />
        ) : (
          <p>Response unavailable</p>
        )}
        {a.wire && <Payload label="Request fingerprints" data={a.wire} />}
        {a.trace && <Identifier label="Trace ID" value={a.trace} />}
        {a.span && <Identifier label="Span ID" value={a.span} />}
      </div>
    </details>
  );
}

export function Evidence({
  sample,
  question,
  grade,
}: {
  sample: Sample;
  question: string;
  grade?: Omit<Result, "at">;
}) {
  const metrics = Object.entries(grade?.metrics ?? {});
  const multi = sample.suite === "prefix";
  return (
    <div className="evi-panel" key={sample._id}>
      <div className="evi-verdict">
        <strong>{grade?.label ?? "No grade"}</strong>
        {grade && (
          <span>
            {grade.score == null
              ? "Unscored"
              : count(grade.score) +
                (sample.id === "cache" ? "% reuse" : " / 100")}
          </span>
        )}
        <span>
          {sample.status === "ok" ? "Completed" : "Stopped"} ·{" "}
          {count(sample.ms)} ms
        </span>
      </div>
      {sample.status !== "ok" && (
        <p className="evi-error">
          Trial {sample.status}
          {sample.error &&
            sample.error !== sample.status &&
            ` · ${sample.error}`}
        </p>
      )}
      <dl className="evi-dialogue">
        <dt>
          {sample.id === "cache"
            ? "Task excerpt"
            : multi
              ? "Initial task"
              : "Question"}
        </dt>
        <dd>{question || "Question unavailable"}</dd>
        <dt>{multi ? "Last answer" : "Final answer"}</dt>
        <dd>{sample.final || "No answer recorded"}</dd>
        {grade && (
          <>
            <dt>Grader</dt>
            <dd className="evi-reason">{grade.explanation}</dd>
          </>
        )}
      </dl>
      {metrics.length > 0 && (
        <dl className="evi-metrics">
          {metrics.map(([key, value]) => (
            <div key={key}>
              <dt>
                {key.replace(/[A-Z]/g, (letter) => " " + letter.toLowerCase())}
              </dt>
              <dd>{count(value)}</dd>
            </div>
          ))}
        </dl>
      )}

      <h3>
        Action history <span>{sample.actions.length}</span>
      </h3>
      {sample.setup != null && sample.actions.length > 0 && (
        <p className="evi-note">
          Includes any actions in the starting history.
        </p>
      )}
      {sample.actions.length === 0 && (
        <p className="evi-note">No tool results recorded.</p>
      )}
      {sample.actions.map((action, i) => (
        <details key={i} className="evi-row">
          <summary className="evi-action">
            <span>{i + 1}</span>
            <code>{action.name}</code>
            <span>{JSON.stringify(action.args)}</span>
            <ChevronDown size={14} />
          </summary>
          <pre tabIndex={0} aria-label={`${action.name} arguments and result`}>
            {JSON.stringify(
              { args: action.args, output: action.output },
              null,
              2,
            )}
          </pre>
        </details>
      ))}

      <h3>
        Model attempts <span>{sample.attempts.length}</span>
      </h3>
      {sample.attempts.length > 0 ? (
        <>
          <p className="evi-note">
            {sample.id === "wire" && "Simulated responses. "}
            Token counts per attempt. A dash means the count was unavailable.
          </p>
          <div className="evi-columns evi-key" aria-hidden="true">
            <span>Request</span>
            <span>Time</span>
            <span>Input</span>
            <span>Output</span>
            <span>Cache read</span>
            <span>Cache write</span>
          </div>
          {sample.attempts.map((a, i) => (
            <Attempt a={a} key={i} />
          ))}
        </>
      ) : (
        <p className="evi-note">No attempts recorded.</p>
      )}

      <h3>Trial records</h3>
      {sample.setup != null && (
        <Payload label="Initial state" data={sample.setup} />
      )}
      {sample.history ? (
        <Payload label="Conversation history" data={sample.history} />
      ) : (
        <p className="evi-note">History unavailable.</p>
      )}
      {grade && <Payload label="Grade record" data={grade} />}
      <Identifier label="Trial ID" value={sample._id} />
      {sample.trace ? (
        <Identifier label="Trace ID" value={sample.trace} />
      ) : (
        <p className="evi-note">No trial trace recorded.</p>
      )}
      <p className="evi-note">
        <a
          href="http://127.0.0.1:18123/clickstack/search"
          target="_blank"
          rel="noreferrer"
        >
          ClickStack Search <ExternalLink size={14} />
        </a>{" "}
        · Filter Logs by TraceId and select the trial time range.
      </p>
    </div>
  );
}
