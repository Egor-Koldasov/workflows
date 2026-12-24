import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  PanelLeft,
  RotateCw,
  Plus,
  Split,
  History,
  Info,
  X,
  Logs,
  Check,
  LoaderCircle,
} from "lucide-react";
import type { Job } from "../../server/src/eval-jobs.ts";
import type {
  RunSummary,
  Detail,
  Batch,
} from "../../server/src/evaluations.ts";
import { api, NewRun, TrialDialog, Modal } from "./EvalDialogs.tsx";
import { selectBatch, rowsFor, runName, day, time } from "./eval-data.ts";
import { Highlights, Trials } from "./EvalResults.tsx";
import { EvaluationCatalog } from "./EvaluationCatalog.tsx";
import "./evaluations.css";
import "./catalog.css";

const validId = (key: string) =>
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key);
function useRun(id: string) {
  return useQuery({
    queryKey: ["evals", "run", id],
    queryFn: ({ signal }) => api<Detail>("/" + id, signal),
    enabled: validId(id),
    refetchOnWindowFocus: false,
  });
}
function BatchSelect({
  data,
  batch,
  onSelect,
  baseline = false,
}: {
  data: Detail;
  batch?: Batch;
  onSelect: (id: string) => void;
  baseline?: boolean;
}) {
  return (
    <select
      aria-label={baseline ? "Baseline grade batch" : "Grade batch"}
      title={batch?.id}
      value={batch?.id ?? ""}
      onChange={(e) => onSelect(e.target.value)}
    >
      {!batch && <option value="">No batch selected</option>}
      {data.batches.map((b, i) => (
        <option key={b.id} value={b.id}>
          Grade {data.batches.length - i} · {time(b.date)}
          {Object.keys(b.grades).length < data.trials.length
            ? " · Partial"
            : ""}
        </option>
      ))}
    </select>
  );
}

export default function Evaluations() {
  const client = useQueryClient();
  const [params, setParams] = useState(
    () => new URLSearchParams(location.search),
  );
  const [drawer, toggle] = useState(false),
    [modal, setModal] = useState(""),
    [dismissed, dismiss] = useState("");
  const [notice, warn] = useState("");
  const pending = useRef(""),
    watch = useRef("");
  const submissions = useRef(new Map<string, string>());
  const update = (next: Record<string, string>, replace = false) => {
    if (replace && next.trial === "" && history.state?.openedTrial) {
      history.back();
      return;
    }
    const q = new URLSearchParams(location.search);
    const previous = q.toString();
    for (const [k, v] of Object.entries(next)) v ? q.set(k, v) : q.delete(k);
    if (previous === q.toString()) return;
    history[replace ? "replaceState" : "pushState"](
      next.trial ? { openedTrial: true } : null,
      "",
      "/evals" + (q.size ? "?" + q : ""),
    );
    setParams(q);
  };
  useEffect(() => {
    document.title = "Evaluations · Workflows";
    const read = () => {
      watch.current = "";
      setParams(new URLSearchParams(location.search));
      setModal("");
      toggle(false);
    };
    addEventListener("popstate", read);
    return () => removeEventListener("popstate", read);
  }, []);
  const historyList = useQuery({
    queryKey: ["evals", "history"],
    queryFn: ({ signal }) => api<RunSummary[]>("", signal),
    refetchOnWindowFocus: false,
  });
  const progress = useQuery({
    queryKey: ["eval-job"],
    queryFn: ({ signal }) => api<{ job: Job | null }>("/jobs", signal),
    refetchInterval: (q) =>
      q.state.data?.job?.status === "running" ? 1200 : false,
  });
  const job = progress.data?.job;
  const mutation = useMutation({
    retry: false,
    mutationFn: ({ id, body }: { id: string; body: object }) =>
      api<Job>("/jobs", undefined, { ...body, id }),
    onSuccess: async (job, request) => {
      submissions.current.delete(JSON.stringify(request.body));
      await client.cancelQueries({ queryKey: ["eval-job"] });
      watch.current = job.id;
      client.setQueryData(["eval-job"], { job });
      void progress.refetch();
    },
    onError: async (e, request) => {
      const latest = await progress.refetch();
      if (latest.data?.job?.id === request.id) {
        submissions.current.delete(JSON.stringify(request.body));
        void client.invalidateQueries({ queryKey: ["evals"] });
      } else
        warn(
          (e instanceof Error ? e.message : "Submission failed.") +
            " Check the latest job before submitting again.",
        );
    },
    onSettled: () => {
      pending.current = "";
    },
  });
  const busy =
    job?.status === "running" ||
    mutation.isPending ||
    !progress.data ||
    progress.isError;
  const submit = (body: object) => {
    if (busy || pending.current) return;
    // Reuse the id after an ambiguous POST, even if the CLI finished while disconnected.
    const key = JSON.stringify(body),
      id = submissions.current.get(key) ?? crypto.randomUUID();
    submissions.current.set(key, id);
    pending.current = id;
    setModal("");
    warn("");
    mutation.mutate({ body, id });
  };
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["evals"] });
    void progress.refetch();
  };
  const runs = historyList.data ?? [];
  const runView =
    params.get("view") === "runs" || params.has("run") || params.has("compare");
  const id = !runView ? "" : (params.get("run") ?? runs[0]?.id ?? "");
  const other = params.get("compare") ?? "";
  const item = runs.find((r) => r.id === id);
  const invalidRun = params.has("run") && !validId(id);
  const invalidBaseline =
    params.has("compare") && (!validId(other) || id === other);
  const run = useRun(id),
    baseline = useRun(invalidBaseline ? "" : other);
  const current = run.data,
    orig = baseline.data;
  const setRun = (key: string) => {
    watch.current = "";
    update({
      evaluation: "",
      focus: "",
      case: "",
      run: key,
      batch: "",
      trial: "",
      compare: "",
      against: "",
    });
    toggle(false);
  };
  useEffect(() => {
    if (!progress.data) return;
    if (watch.current && watch.current !== job?.id) {
      watch.current = "";
      warn(
        "Lost track of the submitted job. Check saved trials before submitting again.",
      );
      void client.invalidateQueries({ queryKey: ["evals"] });
    }
    if (!job) return;
    if (job.status === "running") {
      if (job.run && !runs.some((r) => r.id === job.run))
        void client.invalidateQueries({ queryKey: ["evals", "history"] });
      if (job.run)
        void client.invalidateQueries({ queryKey: ["evals", "run", job.run] });
      return;
    }
    void client.invalidateQueries({ queryKey: ["evals"] });
    if (watch.current === job.id && job.run && job.status === "completed") {
      update({
        evaluation: "",
        focus: "",
        case: "",
        run: job.run,
        batch: job.batch ?? "",
        trial: "",
        compare: "",
        against: "",
      });
    }
    watch.current = "";
  }, [job?.id, job?.done, job?.status, job?.run]);
  const batch = current && selectBatch(current, params.get("batch")),
    prior = orig && selectBatch(orig, params.get("against"));
  const rows = current ? rowsFor(current, batch) : [];
  const before = orig ? rowsFor(orig, prior) : undefined;
  const trial = params.get("trial");
  const selected = rows.find((r) => r.trial?._id === trial),
    evidence = selected ?? before?.find((r) => r.trial?._id === trial);
  const close = () => setModal("");
  const clearTrial = () => update({ trial: "" }, true);
  const chooseComparison = (target: string) =>
    update({ run: id, compare: target, against: "", trial: "" });
  const compare = () =>
    chooseComparison(other ? "" : (runs.find((r) => r.id !== id)?.id ?? ""));
  const stale =
    historyList.isError || run.isError || baseline.isError || progress.isError;
  const waiting =
    historyList.isFetching || run.isFetching || baseline.isFetching;
  return (
    <div className="ev">
      <div className="ev-top">
        {runView && (
          <button
            className="ev-menu"
            aria-label="Run history"
            aria-expanded={drawer}
            onClick={() => toggle(!drawer)}
          >
            <PanelLeft />
          </button>
        )}
        <a href="/" aria-label="Workflows chat">
          <img src="/icon.svg" width="25" height="25" alt="" />
          Workflows
        </a>
        <span>/</span>
        <h1>Evaluations</h1>
        <a href="/cache" className="ev-cache">
          <Logs />
          Cache inspector
        </a>
        <button
          className="ev-refresh"
          aria-label="Refresh evaluations"
          title="Refresh"
          disabled={waiting}
          onClick={refresh}
        >
          <RotateCw />
        </button>
        <button
          className="ev-primary"
          disabled={busy}
          onClick={() => setModal("run")}
        >
          <Plus />
          New run
        </button>
      </div>
      <nav className="ec-nav" aria-label="Evaluations">
        <a href="/evals" aria-current={!runView ? "page" : undefined}>
          Catalog
        </a>
        <a href="/evals?view=runs" aria-current={runView ? "page" : undefined}>
          All runs
        </a>
      </nav>
      {stale && (
        <div role="alert">
          Couldn’t refresh evaluation data.{" "}
          {runs.length > 0 && "Showing saved results."}{" "}
          <button onClick={refresh}>Retry</button>
        </div>
      )}
      {notice && (
        <div role="alert">
          {notice}
          <button onClick={() => warn("")}>Dismiss</button>
        </div>
      )}
      {job && dismissed !== job.id && (
        <div
          className={"ev-job " + (job.status === "failed" ? "ev-warn" : "")}
          role="status"
        >
          {job.status === "running" ? (
            <LoaderCircle />
          ) : job.status === "completed" ? (
            <Check />
          ) : (
            <Info />
          )}
          {job.action === "regrade"
            ? "Regrade"
            : job.live
              ? "Live run"
              : "Offline run"}{" "}
          {job.status} · {job.done} / {job.total ?? "…"} trials {job.error}
          {job.run && job.run !== id && (
            <button onClick={() => setRun(job.run!)}>View run</button>
          )}
          {job.status !== "running" && (
            <button aria-label="Dismiss status" onClick={() => dismiss(job.id)}>
              <X />
            </button>
          )}
        </div>
      )}
      {!runView ? (
        <EvaluationCatalog
          runs={runs}
          params={params}
          update={update}
          loading={historyList.isLoading}
          failed={historyList.isError}
        />
      ) : (
        <div className={"ev-layout " + (drawer ? "ev-open" : "")}>
          <aside className="ev-history">
            <div className="ev-group">
              <History />
              Run history<span>{runs.length}</span>
            </div>
            {runs.map((r, i) => (
              <div key={r.id}>
                {(i === 0 || day(r.date) !== day(runs[i - 1].date)) && (
                  <div className="ev-day">{day(r.date)}</div>
                )}
                <button aria-pressed={r.id === id} onClick={() => setRun(r.id)}>
                  <span>
                    <strong>{runName(r)}</strong>
                    <span className={"ev-mode " + (r.live ? "ev-live" : "")}>
                      <i />
                      {r.live ? "Live" : "Offline"}
                    </span>
                  </span>
                  <span>
                    <time
                      title={r.estimated ? "First grade time" : "Start time"}
                    >
                      {r.estimated ? "≈ " : ""}
                      {time(r.date)}
                    </time>
                    <span>
                      {r.count}
                      {r.count !== r.planned ? "/" + r.planned : ""}{" "}
                      {r.planned === 1 ? "trial" : "trials"}
                    </span>
                  </span>
                  <code>{r.id.slice(0, 8)}</code>
                </button>
              </div>
            ))}
            {runs.some((r) => r.estimated) && (
              <small>≈ First saved grade time</small>
            )}
          </aside>
          <div className="ev-main" key={id}>
            {invalidRun ? (
              <div role="alert">
                Invalid run link. <a href="/evals?view=runs">View runs</a>
              </div>
            ) : !current ? (
              <div className="ev-empty">
                {run.isLoading || historyList.isLoading
                  ? "Loading evaluations…"
                  : stale
                    ? "Run unavailable"
                    : "No evaluations yet. Start a new offline run."}
              </div>
            ) : (
              <>
                <div className="ev-summary">
                  <div>
                    <div className="ev-title">
                      <h2>{item ? runName(item) : "Run"}</h2>
                      <button
                        title="Run details"
                        aria-label="Run details"
                        onClick={() => setModal("details")}
                      >
                        <Info />
                      </button>
                    </div>
                    <div className="ev-sub">
                      {current.run.model} · {current.run.revision.slice(0, 7)}
                      {current.run.agentDirty && " + edits"} ·{" "}
                      {current.trials.length} / {rows.length} trials
                    </div>
                  </div>
                  <div className="ev-tools">
                    <BatchSelect
                      data={current}
                      batch={batch}
                      onSelect={(batch) => update({ run: id, batch })}
                    />
                    <button
                      disabled={busy || !current.trials.length}
                      onClick={() => setModal("regrade")}
                    >
                      <RotateCw size={14} />
                      Regrade
                    </button>
                    <button
                      disabled={runs.length < 2 && !other}
                      aria-pressed={!!other}
                      onClick={compare}
                    >
                      <Split size={14} />
                      {other ? "Exit comparison" : "Compare"}
                    </button>
                  </div>
                </div>
                {params.has("batch") && !batch && (
                  <div role="alert">
                    Selected grade batch unavailable.{" "}
                    <button onClick={() => update({ batch: "" })}>
                      Use latest
                    </button>
                  </div>
                )}
                {invalidBaseline ? (
                  <div role="alert">
                    Invalid baseline.{" "}
                    <button onClick={() => chooseComparison("")}>Clear</button>
                  </div>
                ) : other ? (
                  <div className="ev-baseline">
                    <span>Baseline</span>
                    <select
                      aria-label="Baseline run"
                      value={other}
                      onChange={(e) => chooseComparison(e.target.value)}
                    >
                      {runs
                        .filter((r) => r.id !== id)
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            {runName(r)} · {day(r.date)} · {time(r.date)} ·{" "}
                            {r.id.slice(0, 8)}
                          </option>
                        ))}
                    </select>
                    {orig && (
                      <BatchSelect
                        baseline
                        data={orig}
                        batch={prior}
                        onSelect={(against) => update({ against })}
                      />
                    )}
                    <span>Selected − baseline</span>
                  </div>
                ) : (
                  <Highlights rows={rows} />
                )}
                {orig && params.has("against") && !prior && (
                  <div role="alert">
                    Baseline grades unavailable.{" "}
                    <button onClick={() => update({ against: "" })}>
                      Use latest
                    </button>
                  </div>
                )}
                {invalidBaseline ? null : other && !orig ? (
                  <div className="ev-empty">
                    {baseline.isError
                      ? "Baseline unavailable"
                      : "Reading baseline…"}
                  </div>
                ) : (
                  <Trials
                    key={id + other}
                    rows={rows}
                    before={before}
                    open={(trial) => update({ run: id, trial })}
                  />
                )}
                {trial && evidence && (
                  <TrialDialog
                    run={selected ? id : other}
                    row={evidence}
                    close={clearTrial}
                  />
                )}
                {trial && !evidence && !waiting && (
                  <div role="alert">
                    Trial unavailable.{" "}
                    <button onClick={clearTrial}>Close</button>
                  </div>
                )}
                {modal === "details" && (
                  <Modal name="Run details" close={close} wide>
                    <div className="ev-info">
                      <p>Run ID</p>
                      <code>{id}</code>
                      <p>{item?.estimated ? "First grade" : "Started"}</p>
                      {day(item?.date ?? null)} · {time(item?.date ?? null)}
                      <p>Grade batch</p>
                      <code>{batch?.id ?? "Not graded"}</code>
                      <p>Grader source</p>
                      <code>{batch?.source ?? "—"}</code>
                      <details>
                        <summary>Configuration and cases</summary>
                        <pre>{JSON.stringify(current.run, null, 2)}</pre>
                      </details>
                    </div>
                  </Modal>
                )}
                {modal === "regrade" && (
                  <Modal name="Regrade this run" close={close}>
                    <div className="ev-form">
                      <p>
                        Score {current.trials.length} saved trials with the
                        current graders. Earlier grade batches will stay
                        available. No model requests will be made.
                      </p>
                      <div className="ev-buttons">
                        <button onClick={close}>Cancel</button>
                        <button
                          className="ev-primary"
                          disabled={busy}
                          onClick={() => submit({ action: "regrade", run: id })}
                        >
                          Regrade trials
                        </button>
                      </div>
                    </div>
                  </Modal>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {modal === "run" && (
        <NewRun close={close} disabled={busy} submit={submit} />
      )}
    </div>
  );
}
