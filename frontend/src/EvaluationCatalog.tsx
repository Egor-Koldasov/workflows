import {
  ArrowUpRight,
  ChevronRight,
  Check,
  Clock3,
  Layers,
  MousePointer2,
  ScanEye,
  Database,
} from "lucide-react";
import type { RunSummary } from "../../server/src/evaluations.ts";
import {
  catalog,
  day,
  time,
  measure,
  evaluationHistory,
  title,
  type Evaluation,
  type HistoryEntry,
} from "./eval-data.ts";
import { Trials } from "./EvalResults.tsx";
import { TrialDialog } from "./EvalDialogs.tsx";

const icons = {
  wire: Layers,
  cache: Database,
  ranking: MousePointer2,
  visibility: ScanEye,
};
function Stamp({ run }: { run: RunSummary }) {
  return (
    <span className="ec-stamp">
      {day(run.date)}
      <small>
        {run.estimated ? "≈ " : ""}
        {time(run.date)}
      </small>
    </span>
  );
}

function Value({
  evaluation,
  entry,
}: {
  evaluation: Evaluation;
  entry: HistoryEntry;
}) {
  const m = measure(evaluation.id, entry);
  const { rows } = entry;
  const incomplete = m.count < m.planned;
  const state = !rows.some((r) => r.trial)
    ? "No trials saved"
    : !rows.some((r) => r.grade)
      ? "Ungraded"
      : "Unscored";
  const passed = evaluation.id === "wire" && m.value === "Passed";
  return (
    <span className="ec-result">
      <strong
        className={
          passed
            ? "ev-ok"
            : m.value === "Failed"
              ? "ev-bad"
              : incomplete && !m.count
                ? "ev-warn"
                : ""
        }
      >
        {passed && <Check size={14} />}
        {m.count ? m.value : state}
      </strong>
      <small>
        {incomplete ? (
          <span className="ev-warn">
            {m.count}/{m.planned} scored{m.count ? " · " : ""}
          </span>
        ) : null}
        {m.count ? m.detail : ""}
      </small>
    </span>
  );
}

type Props = {
  runs: RunSummary[];
  params: URLSearchParams;
  update: (next: Record<string, string>, replace?: boolean) => void;
  loading: boolean;
  failed: boolean;
};
export function EvaluationCatalog({
  runs,
  params,
  update,
  loading,
  failed,
}: Props) {
  const active = params.get("evaluation");
  const evaluation = catalog.find((e) => e.id === active);
  const unavailable = loading || (failed && !runs.length);
  const placeholder = loading ? "Loading…" : "Unavailable";
  if (!active)
    return (
      <div className="ec-page">
        <div className="ec-inner">
          <h2>Evaluation catalog</h2>
          <div className="ec-table">
            <div className="ec-line ec-label">
              <span>Evaluation</span>
              <span>Mode</span>
              <span>Latest result</span>
              <span>Recorded</span>
              <span>Runs</span>
              <span />
            </div>
            {catalog.map((e) => {
              const history = evaluationHistory(runs, e);
              const latest = history.find(
                (row) => measure(e.id, row).count > 0,
              );
              const Icon = icons[e.id];
              return (
                <a
                  key={e.id}
                  className="ec-line"
                  href={"/evals?evaluation=" + e.id}
                >
                  <span className="ec-name">
                    <Icon />
                    <span>
                      <strong>{e.name}</strong>
                      <small>{e.description}</small>
                    </span>
                  </span>
                  <span
                    className={"ev-mode " + (e.id === "wire" ? "" : "ev-live")}
                  >
                    <i />
                    {e.id === "wire" ? "Offline" : "Live"}
                  </span>
                  <span>
                    {latest ? (
                      <Value evaluation={e} entry={latest} />
                    ) : history.length ? (
                      <Value evaluation={e} entry={history[0]} />
                    ) : unavailable ? (
                      placeholder
                    ) : (
                      "Never run"
                    )}
                    {latest && latest !== history[0] && (
                      <small className="ev-warn">Newer run unscored</small>
                    )}
                  </span>
                  {latest || history.length ? (
                    <Stamp run={(latest ?? history[0]).run} />
                  ) : (
                    <span>—</span>
                  )}
                  <span className="ec-total">
                    {unavailable ? "—" : history.length}
                    <small> {history.length === 1 ? "run" : "runs"}</small>
                  </span>
                  <ChevronRight />
                </a>
              );
            })}
          </div>
          {runs.some((r) => r.estimated) && (
            <p className="ec-note">≈ Estimated from the first saved grade.</p>
          )}
        </div>
      </div>
    );
  if (!evaluation)
    return (
      <div role="alert">
        Unknown evaluation. <a href="/evals">Open catalog</a>
      </div>
    );
  const all = evaluationHistory(runs, evaluation);
  const cases = [
    ...new Set([
      ...evaluation.cases,
      ...all.flatMap((entry) => entry.rows.map((row) => row.id)),
    ]),
  ];
  const filtered = params.get("case");
  const history = filtered
    ? evaluationHistory(runs, evaluation, filtered)
    : all;
  const focus = params.get("focus");
  const entry = focus
    ? history.find((item) => item.run.id === focus)
    : history[0];
  const trial = params.get("trial");
  const selected = trial
    ? entry?.rows.find((r) => r.trial?._id === trial)
    : undefined;
  const choose = (id: string) => update({ case: id, focus: "", trial: "" });
  const Icon = icons[evaluation.id];
  return (
    <div className="ec-page">
      <div className="ec-inner">
        <div className="ec-title">
          <Icon />
          <h2>{evaluation.name}</h2>
          <span
            className={"ev-mode " + (evaluation.id === "wire" ? "" : "ev-live")}
          >
            <i />
            {evaluation.id === "wire" ? "Offline" : "Live"}
          </span>
        </div>
        <p className="ec-description">{evaluation.description}</p>
        {cases.length > 1 && (
          <div
            className="ev-tabs ec-cases"
            role="group"
            aria-label="Filter history by case"
          >
            <button aria-pressed={!filtered} onClick={() => choose("")}>
              All cases
            </button>
            {cases.map((c) => (
              <button
                key={c}
                aria-pressed={filtered === c}
                onClick={() => choose(c)}
              >
                {title(c)}
              </button>
            ))}
          </div>
        )}
        <div className="ec-section">
          <Clock3 />
          Run history{!unavailable && <small>{history.length}</small>}
        </div>
        {unavailable ? (
          <p>{placeholder}</p>
        ) : !history.length ? (
          <p className="ec-none">
            {filtered && !cases.includes(filtered)
              ? "Unknown case."
              : "No runs yet."}
          </p>
        ) : (
          <>
            <div className="ec-table ec-history">
              <div className="ec-line ec-label">
                <span>Recorded</span>
                <span>Agent revision</span>
                <span>Model</span>
                <span>Result</span>
                <span>Grader source</span>
                <span />
              </div>
              {history.map((h) => {
                const r = h.run;
                return (
                  <button
                    className="ec-line"
                    key={r.id}
                    aria-pressed={entry === h}
                    onClick={() => {
                      update({ focus: r.id, trial: "" });
                      requestAnimationFrame(() => {
                        const section = document.getElementById("ec-trials");
                        if (
                          section &&
                          section.getBoundingClientRect().bottom >
                            window.innerHeight - 100
                        )
                          section.scrollIntoView({ block: "start" });
                      });
                    }}
                  >
                    <Stamp run={r} />
                    <span>
                      <code>{r.revision.slice(0, 8)}</code>
                      {r.agentDirty && (
                        <span className="ev-warn"> + edits</span>
                      )}
                      <small>Run {r.id.slice(0, 8)}</small>
                    </span>
                    <span className="ec-model">
                      {r.model}
                      <small>
                        {evaluation.id === "wire"
                          ? "Offline check"
                          : r.live
                            ? "Live run"
                            : "Offline run"}
                      </small>
                    </span>
                    <Value evaluation={evaluation} entry={h} />
                    <span className="ec-grade" title={r.batch?.source}>
                      <code>{r.batch?.source?.slice(0, 8) ?? "—"}</code>
                      <small>
                        {r.batch
                          ? "Batch " + r.batch.id.slice(0, 8)
                          : "No grades"}
                      </small>
                    </span>
                    <ChevronRight />
                  </button>
                );
              })}
            </div>
            <p className="ec-note">
              Each row uses one grade batch.{" "}
              {history.some((h) => h.run.estimated) &&
                "≈ First saved grade time. "}
              {new Set(history.map((h) => h.run.batch?.source)).size > 1 &&
                "Grader sources differ. Regrade with the same source for a matched comparison."}
            </p>
          </>
        )}
        {entry ? (
          <>
            <div id="ec-trials" className="ec-section">
              Trials{" "}
              <small>
                {entry.rows.length} · {entry.run.id.slice(0, 8)}
              </small>
              <a
                href={
                  "/evals?run=" +
                  entry.run.id +
                  (entry.run.batch ? "&batch=" + entry.run.batch.id : "")
                }
              >
                Open full run <ArrowUpRight size={14} />
              </a>
            </div>
            <Trials
              key={entry.run.id + filtered}
              rows={entry.rows}
              open={(trial) => update({ focus: entry.run.id, trial })}
              scoped
            />
          </>
        ) : (
          focus &&
          !unavailable && (
            <div role="alert">
              Run unavailable.{" "}
              <button onClick={() => update({ focus: "", trial: "" })}>
                Show latest
              </button>
            </div>
          )
        )}
        {trial &&
          !unavailable &&
          (entry && selected ? (
            <TrialDialog
              run={entry.run.id}
              row={selected}
              close={() => update({ trial: "" }, true)}
            />
          ) : (
            <div role="alert">
              Trial unavailable.{" "}
              <button onClick={() => update({ trial: "" }, true)}>
                Dismiss
              </button>
            </div>
          ))}
      </div>
    </div>
  );
}
