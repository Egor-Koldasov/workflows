import { useState } from "react";
import {
  Check,
  ChevronRight,
  CircleDashed,
  ArrowUpRight,
  Search,
} from "lucide-react";
import {
  matchRows,
  outcomes,
  score,
  suites,
  title,
  variants,
  type Row,
} from "./eval-data.ts";

export function Highlights({ rows }: { rows: Row[] }) {
  const {
    wire,
    wirePassed,
    wireScored,
    plannedRanks,
    plannedVisible,
    plannedCache,
    cache,
    warm,
    cached,
    ranks,
    visible,
    correct,
  } = outcomes(rows);
  const passed = wire.filter((r) => r.grade?.score === 100).length;
  const counts = visible.filter((r) => r.grade?.label === "uncertain").length;
  return (
    <div className="ev-highlights">
      <div>
        <span>Stable prefix</span>
        <strong
          className={
            wire.length
              ? wirePassed
                ? "ev-ok"
                : wireScored === wire.length
                  ? "ev-bad"
                  : "ev-warn"
              : ""
          }
        >
          {wire.length ? (
            wirePassed ? (
              <>
                <Check />
                Passed
              </>
            ) : wireScored < wire.length ? (
              "Partial"
            ) : (
              passed + " / " + wire.length
            )
          ) : (
            "—"
          )}
        </strong>
        <small>
          {wire.length
            ? wireScored + " of " + wire.length + " scored"
            : "No score"}
        </small>
      </div>
      <div>
        <span>Warm cache hits</span>
        <strong>{warm ? score((100 * cached) / warm) + "%" : "—"}</strong>
        <small>
          {warm
            ? cached.toLocaleString() +
              " of " +
              warm.toLocaleString() +
              " tokens" +
              (plannedCache > cache.length ? " · Partial" : "")
            : "No measured usage"}
        </small>
      </div>
      <div>
        <span>
          Navigation ranking
          {plannedRanks > 0 && (
            <small>
              {" "}
              · {ranks[0].n}/{plannedRanks} matched
            </small>
          )}
        </span>
        {ranks[0].n ? (
          <div className="ev-ranks">
            {ranks.map((r) => (
              <div key={r.name}>
                <span>{r.name}</span>
                <i>
                  <b style={{ width: r.mean + "%" }} />
                </i>
                <strong>{score(r.mean)}</strong>
              </div>
            ))}
          </div>
        ) : (
          <strong>—</strong>
        )}
      </div>
      <div>
        <span>Self-visibility</span>
        <strong>
          {visible.length ? correct + " / " + visible.length : "—"}
        </strong>
        <small>
          {visible.length
            ? "Correct · " +
              counts +
              " uncertain" +
              (plannedVisible > visible.length ? " · Partial" : "")
            : "No score"}
        </small>
      </div>
    </div>
  );
}

function Result({ row }: { row?: Row }) {
  if (!row) return <span className="ev-quiet">Not in plan</span>;
  if (!row.trial) return <span className="ev-quiet">No trial</span>;
  const label =
    row.grade?.label ??
    (row.trial.status === "ok" ? "Ungraded" : row.trial.status);
  const tone =
    row.grade?.score == null
      ? "ev-quiet"
      : (row.id === "cache" && row.grade.score === 0) || label === "uncertain"
        ? "ev-warn"
        : row.grade.score === 0
          ? "ev-bad"
          : row.grade.score >= 80
            ? "ev-ok"
            : "ev-warn";
  return (
    <span className={"ev-outcome " + tone}>
      <i />
      {label}
    </span>
  );
}

function Delta({ value }: { value: number | null }) {
  if (value == null) return <span className="ev-quiet">—</span>;
  return (
    <span className={value > 0 ? "ev-ok" : value < 0 ? "ev-bad" : "ev-quiet"}>
      {value > 0 ? "+" : ""}
      {score(value)}
    </span>
  );
}

export function Trials({
  rows,
  before,
  open,
  scoped = false,
}: {
  scoped?: boolean;
  rows: Row[];
  before?: Row[];
  open: (id: string) => void;
}) {
  const [suite, setSuite] = useState("all"),
    [query, setQuery] = useState("");
  const pairs = matchRows(rows, before ?? []);
  const groups = ["all", ...new Set(pairs.map((p) => p.row.suite))];
  const visible = pairs.filter(
    ({ row, left, right }) =>
      (suite === "all" || row.suite === suite) &&
      [
        title(row.id),
        row.candidate,
        row.id,
        row.question,
        left?.grade?.label,
        right?.grade?.label,
        left?.trial?._id,
        right?.trial?._id,
      ]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const mismatches = pairs.filter((p) => p.mismatch).length;
  const match = pairs.filter((p) => p.delta != null);
  return (
    <>
      {before && (
        <div className="ev-deltas">
          <strong>{match.length} matched</strong>
          <span className="ev-ok">
            {match.filter((p) => p.delta! > 0).length} improved
          </span>
          <span className="ev-bad">
            {match.filter((p) => p.delta! < 0).length} declined
          </span>
          <span>{match.filter((p) => p.delta === 0).length} unchanged</span>
          <span>{pairs.length - match.length - mismatches} gaps</span>
          {mismatches > 0 && (
            <span className="ev-warn">
              {mismatches} excluded · case or grader source differs
            </span>
          )}
        </div>
      )}
      {!scoped && (
        <div className="ev-filter">
          <div className="ev-tabs">
            {groups.map((s) => (
              <button
                key={s}
                aria-pressed={s === suite}
                onClick={() => setSuite(s)}
              >
                {s === "all" ? "All trials" : suites[s]}
                <small>
                  {s === "all"
                    ? pairs.length
                    : pairs.filter((p) => p.row.suite === s).length}
                </small>
              </button>
            ))}
          </div>
          <label>
            <Search size={14} />
            <input
              type="search"
              aria-label="Filter trials"
              placeholder="Filter trials"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        </div>
      )}
      <div className={"ev-table " + (before ? "ev-comparing" : "")}>
        <div className="ev-grid ev-head">
          <span>Case</span>
          <span>Variant</span>
          {before ? (
            <>
              <span>Baseline</span>
              <span>Selected</span>
              <span>Change</span>
            </>
          ) : (
            <>
              <span>Outcome</span>
              <span>Score</span>
              <span title="Tool results, including actions in the starting history">
                History
              </span>
              <span>Time</span>
              <span />
            </>
          )}
        </div>
        {visible.map(({ row, left, right, delta, mismatch }, i) => {
          const t = row.trial;
          const info = (
            <>
              <span className="ev-name">
                <small>{String(i + 1).padStart(2, "0")}</small>
                {title(row.id)}
                {pairs.some((p) => p.row.repeat > 1) && " #" + row.repeat}
              </span>
              <span className="ev-variant">
                {row.suite === "ranking"
                  ? variants[row.candidate]
                  : suites[row.suite]}
              </span>
            </>
          );
          if (before)
            return (
              <div className="ev-grid" key={row.key}>
                {info}
                {[left, right].map((r, n) => (
                  <button
                    key={n}
                    disabled={!r?.trial}
                    onClick={() => open(r!.trial!._id)}
                    title={
                      r?.trial
                        ? "Open " + (n ? "selected" : "baseline") + " trial"
                        : undefined
                    }
                  >
                    <span className="ev-compact">
                      {n ? "Selected" : "Baseline"}
                    </span>
                    <Result row={r} />
                    <b>
                      {score(r?.grade?.score)}
                      {r?.id === "cache" && r.grade?.score != null ? "%" : ""}
                    </b>
                    {r?.trial && <ArrowUpRight size={14} />}
                  </button>
                ))}
                <span className="ev-change">
                  {mismatch ? (
                    <small className="ev-warn">{mismatch}</small>
                  ) : (
                    <Delta value={delta} />
                  )}
                </span>
              </div>
            );
          return (
            <button
              key={row.key}
              className="ev-grid"
              disabled={!t}
              onClick={() => open(t!._id)}
            >
              {info}
              <Result row={row} />
              <b className="ev-score">
                {score(row.grade?.score)}
                {row.id === "cache" && row.grade?.score != null ? "%" : ""}
              </b>
              <span
                className="ev-count"
                title="Tool results, including actions in the starting history"
              >
                {t?.calls ?? "—"}
              </span>
              <span className="ev-duration">
                {t ? (t.ms / 1000).toFixed(1) + "s" : "—"}
              </span>
              <ChevronRight size={15} />
            </button>
          );
        })}
        {!visible.length && (
          <div className="ev-empty">
            <CircleDashed />
            No matching trials
          </div>
        )}
      </div>
    </>
  );
}
