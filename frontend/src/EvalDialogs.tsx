import { useState, useRef, useEffect, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import type { Sample } from "../../server/evals/records.ts";
import type { Row } from "./eval-data.ts";
import { title, variants } from "./eval-data.ts";
import { Evidence } from "./Evidence.tsx";

export async function api<T>(
  path: string,
  signal?: AbortSignal,
  body?: object,
): Promise<T> {
  const res = await fetch("/api/evals" + path, {
    signal,
    method: body ? "POST" : "GET",
    headers: {
      "X-Workflows-Evaluations": "1",
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (!res.ok)
    throw Error(
      res.status === 409
        ? "Another evaluation is running."
        : res.status === 403
          ? "This workspace is only available to the local owner."
          : res.status === 404
            ? "This record is unavailable."
            : "Couldn’t reach the evaluation service.",
    );
  return res.json();
}

export function Modal({
  name,
  close,
  children,
  wide = false,
}: {
  name: string;
  close: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      className={"ev-dialog " + (wide ? "ev-wide" : "")}
      aria-label={name}
      ref={ref}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="ev-modal">
        <div className="ev-dialog-title">
          <h2>{name}</h2>
          <button aria-label="Close" onClick={close}>
            <X />
          </button>
        </div>
        <div className="ev-scroll">{children}</div>
      </div>
    </dialog>
  );
}
export function TrialDialog({
  run,
  row,
  close,
}: {
  run: string;
  row: Row;
  close: () => void;
}) {
  const sample = useQuery({
    queryKey: ["eval-trial", run, row.trial!._id],
    queryFn: ({ signal }) =>
      api<Sample>("/" + run + "/trials/" + row.trial!._id, signal),
    gcTime: 0,
  });
  return (
    <Modal
      wide
      name={
        title(row.id) + " · " + variants[row.candidate] + " · #" + row.repeat
      }
      close={close}
    >
      {sample.data ? (
        <Evidence
          question={row.question}
          grade={row.grade}
          sample={sample.data}
        />
      ) : sample.isError ? (
        <p role="alert">{sample.error.message}</p>
      ) : (
        "Reading trial…"
      )}
    </Modal>
  );
}
const plans = {
  prefix: { name: "Prefix and cache", trials: 2, calls: 3 },
  ranking: { name: "Navigation ranking", trials: 15, calls: 120 },
  visibility: { name: "Self-visibility", trials: 9, calls: 27 },
  all: { name: "All suites", trials: 26, calls: 150 },
};
export function NewRun({
  close,
  submit,
  disabled,
}: {
  close: () => void;
  submit: (body: object) => void;
  disabled: boolean;
}) {
  const [live, mode] = useState(false),
    [suite, choose] = useState<keyof typeof plans>("all"),
    [repeat, times] = useState(1),
    [confirmed, confirm] = useState(false);
  const plan = live ? plans[suite] : { trials: 1, calls: 0 };
  return (
    <Modal name="New run" close={close}>
      <div className="ev-form">
        <div className="ev-options">
          {[false, true].map((x) => (
            <button
              key={String(x)}
              aria-pressed={x === live}
              onClick={() => {
                mode(x);
                confirm(false);
              }}
            >
              {x ? "Live provider" : "Offline"}
            </button>
          ))}
        </div>
        <label>
          Suite
          <select
            disabled={!live}
            value={live ? suite : "wire"}
            onChange={(e) => {
              choose(e.target.value as keyof typeof plans);
              confirm(false);
            }}
          >
            {live ? (
              Object.entries(plans).map(([key, v]) => (
                <option key={key} value={key}>
                  {v.name}
                </option>
              ))
            ) : (
              <option value="wire">Stable prefix</option>
            )}
          </select>
        </label>
        <label>
          Repetitions
          <select
            value={repeat}
            onChange={(e) => {
              times(+e.target.value);
              confirm(false);
            }}
          >
            {[1, 2, 3].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <p>
          {plan.trials * repeat}{" "}
          {plan.trials * repeat === 1 ? "trial" : "trials"} ·{" "}
          {live
            ? "Up to " + plan.calls * repeat + " live model steps"
            : "No provider calls"}
        </p>
        {live ? (
          <label className="ev-consent">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => confirm(e.target.checked)}
            />
            I authorize billable OpenAI requests using Workflows credentials.
            Only synthetic tasks and the configured agent instructions will be
            sent.
          </label>
        ) : (
          <p className="ev-quiet">
            Checks serialized requests with simulated responses and an isolated
            journal. Switch to live to measure provider cache hits or agent
            behavior.
          </p>
        )}
        <div className="ev-buttons">
          <button onClick={close}>Cancel</button>
          <button
            className="ev-primary"
            disabled={disabled || (live && !confirmed)}
            onClick={() =>
              submit({
                action: "run",
                suite: live ? suite : "prefix",
                repeat,
                live,
                confirmLive: confirmed,
              })
            }
          >
            {live ? "Start paid run" : "Start offline run"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
