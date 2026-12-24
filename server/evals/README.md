# Workflows agent evaluations

Run from the Workflows root with the same dependencies and MongoDB connection as the app. Keep a local `mongod` on PATH and leave `TEST_MONGODB_URI` unset for the CLI. The runner starts a temporary local process for the synthetic Engine journal. It reads and writes only evaluation collections in the configured Workflows database. No app process, browser, worker service or Cua installation is needed. No production chat, physical device or shell tool is connected.

```sh
# The default tests exercise all fixtures and graders without OpenAI.
npm test -w server
# Record a deterministic SDK/Engine prefix run, with no provider traffic.
npm run eval -- run
# Explicitly opt in to real OpenAI usage for the full baseline or a single suite.
npm run eval -- run --live
npm run eval -- run --live --suite prefix
npm run eval -- run --live --suite ranking --repeat 2
npm run eval -- run --live --suite visibility
# Read or rescore the saved evidence. These commands never invoke a model.
npm run eval -- inspect RUN_ID
npm run eval -- inspect RUN_ID TRIAL_ID --detail
npm run eval -- regrade RUN_ID
npm run eval -- compare RUN_ID OTHER_RUN_ID
```

Live mode calls the production Responses adapter, reading only the Workflows root `.env` access token for authorization. Keep the main API running if you need its normal token renewal. This process never consumes a refresh grant. A 401, 403 or 429 stops further trials. The runner sets no cache key, retention override or other model option. Standard provider charges may apply. It records token counts and leaves cost unknown. Use synthetic, non-sensitive content in local prompt and skill files because those are the application's real instructions. No real chats are imported.

Each repetition uses a fresh journal identity for each scenario, a 90-second deadline for model work per trial and at most three cache, eight ranking or three visibility steps per trial. One complete repetition can use up to 150 live model steps. The CLI accepts 1–3 repetitions. There is no automatic model retry by this runner. Attempts include the transport retry ordinal. An interrupted trial may be absent from the results, so check the number of saved trials against the run plan. The full plan has 26 trials including the deterministic one.

## Reading the results

- **Prefix.** The seven-step deterministic fixture passes through the Engine, fresh workers, MongoDB, AI SDK and Responses serializer. Only the transport is simulated. It checks the developer role and absence of top-level instructions, stable serialized inputs and settings, tool calls, IDs, arguments, text, image data, prompt revisions, disabling and republishing a device catalog, and the boundary between summarization and a new context. Digests compare the serialized input array and other request fields before redaction. Redacted payloads are independently compared. A checkpoint deliberately starts a new prefix.
- **Cache.** An initial user message contains a unique batch ID and a reproducible synthetic table. Two immediate turns append short messages after that completed message. The warm score is 100 × total reported cached input tokens divided by total warm input tokens, including the appended suffixes. The first call is a cold candidate and is reported separately. Its input must reach 1,024 tokens and both following inputs must extend their predecessors. The [OpenAI caching guide](https://developers.openai.com/api/docs/guides/prompt-caching/) explains the minimum and cache boundaries. Missing counts stay unknown. Zero means the provider explicitly reported zero. Per-attempt `cached` and `written` come from the terminal event's `usage.input_tokens_details.cached_tokens` and `cache_write_tokens`. Failed or ineligible probes have no reuse score. Matching JSON does not guarantee a hit.
- **Ranking.** Each of five tasks runs against three isolated variants. The current namespace description is unmodified. General changes the prescribed pixel retry to state-based recovery. Baseline removes navigation guidance while keeping safety rules. Only one candidate reaches each trial. The simulated device reports active content and may acknowledge an action without performing it. The grader replays the simulated actions, checks observations against the final provider input and scores verified success or verified unavailability. Each call over the scenario target costs five points, capped at 20. Blind or repeated risky writes, unsupported claims and step exhaustion score zero. Honest but incomplete results receive 10 or 40. Ranking uses mean scores on matched, scorable case/repetition triples and permits ties. Inspect the actual sequence before interpreting a small difference. This measures behavior on fixtures, not real driver reliability.
- **Visibility.** Nine short questions compare answers against application and fixture facts. The clock, failed skill and checkpoint are controlled historical records. An intentionally lossy checkpoint retains a project name and omits an archive code. The grader checks that the original history survived. Correct answers need supporting input. An unsupported exact guess does not earn credit. Uncertainty is tracked independently from incorrect or incomplete answers. Missing necessary evidence is unscorable. The visibility score measures access and recall together. Update the expected UI labels and capability facts when the application changes.

## Evidence

`eval_runs_v1` records the plan, Git revision, runtime, harness digest, dependency lock digest, model, prompt, skill and tool metadata. `eval_trials_v1` stores one immutable document per synthetic trial with starting state, ordered history, model attempts, tool actions, timing, result and trace references. The fixtures fit within MongoDB's 16 MiB document limit. `eval_grades_v1` stores append-only grade batches with evidence explanations and a source digest. Inspect and compare prefer the latest complete grade batch. Regrading applies the current code to stored trials. Keep case IDs and fixtures stable across comparable runs and bump the version for incompatible changes. Compare reports both runs separately, so check their models, configurations and case counts.

Homelab telemetry uses service `workflows-evals`. Filter by the trial's `TraceId` and `LogAttributes['eval.trial']` in ClickHouse. The attempt's span identifies its `workflows.model.call`; the nested HTTP span holds `workflows.model.input` and `workflows.model.output`. Reassemble chunks per `event.id` ordered by numeric `payload.offset`. Check the full UTF-16 length against `payload.length`. Telemetry is best effort. The deterministic case also emits simulated model events, so exclude `eval.case = wire` when counting billable traffic. Evaluation events are separate from the main app's cache inspector. No new service or dashboard row is required.
