# Workflows

A personal TypeScript lab. The main chat runs the [AI SDK engine](core/DESIGN.md) and [Fastify API](server/src/http.ts). The owner maintains the separate [manual loop](manual/src/design/agent.ts) and CLI in `manual/`. See [AGENTS.md](AGENTS.md) before editing it.

## Run locally

Use Node 22.22+ and npm. Run `npm ci` from the repository root. Keep your existing ignored root `.env`. For a fresh checkout copy [.env.example](.env.example) to `.env` and supply `ACCESS_TOKEN` for OpenAI Responses with `gpt-6.3-astra`. See [OpenAI access](#openai-access) for optional automatic renewal.

The API uses Homelab MongoDB through the SSH tunnel on this Mac. Run `~/.config/vps1-mongo/tunnel start` if needed. It forwards local port 27018 to the VPS loopback port 27017. The API uses `MONGODB_URI` when set, otherwise it reads `~/.config/vps1-mongo/uri`. For a separate local MongoDB explicitly set `MONGODB_URI=mongodb://127.0.0.1:27017`. The default database is `workflows`. Back up both new collections, `agent_sessions` and `agent_entries`. Previous conversation collections stay untouched. The new application starts with fresh chats.

Run `npm run dev` and open [Workflows](http://127.0.0.1:5173/). Each user has one ongoing conversation, queue and Stop control. The bare URL opens the owner identified by `ASSISTANT_USER_ID` (default `owner`). Try [Alice](http://127.0.0.1:5173/?user=alice) and [Bob](http://127.0.0.1:5173/?user=bob) in separate tabs. Each test ID is case-sensitive with 1–64 ASCII letters, digits, underscores or hyphens and must start with a letter or digit. Repeated or invalid IDs fail. Test users share model credentials and **cannot use devices**, even if the ID matches the owner.

This is a private loopback lab with **no login**. Local clients can always open the bare owner URL. Do not publish the UI, API or proxy. Use synthetic data for tests.

| Command | Runs |
| --- | --- |
| `npm run dev` | API and frontend together |
| `npm run web` | React client and Vite proxy on 5173 |
| `npm run api` | Fastify, worker and server-sent events on 3000 |
| `npm run connector` | Share a trusted Mac with the owner chat |
| `npm run chat` | Owner’s manual CLI |
| `npm run realtime` | Talk to GPT-Live 1.1 in the terminal |
| `npm run inspector` | Inspect voice traces without starting voice |
| `npm run typecheck` / `npm run build` | All workspaces |
| `npm test` | Core, server, connector and frontend checks |

Tests start a disposable local `mongod` from PATH. Alternatively set `TEST_MONGODB_URI` in the shell to a test server where you can create and drop a randomly named database. Tests ignore the project's `.env`. Set `TEST_CUA_DRIVER=1` to check the installed Cua catalog. Run `npm test -w realtime` for the independent voice CLI.

## Agent evaluations

Open [Evaluations](http://127.0.0.1:5173/evals) from the owner chat to run, inspect, regrade or compare saved trials. See [the evaluation guide](server/evals/README.md) for stable-prefix checks, live cache measurements, simulated navigation rankings and self-visibility questions. Run `npm run eval -- run` for a deterministic prefix check. Live provider usage requires explicit confirmation in the UI or `--live` in the CLI.

## Cache inspector

With `npm run dev` running, open [Cache inspector](http://127.0.0.1:5173/cache) or use **Activity → Open cache inspector**. The inspector follows the same local user scope as the chat, including [test users](http://127.0.0.1:5173/cache?user=alice). It reads existing Homelab ClickHouse traces through the restricted sibling `../infra/telemetry/query.sh` helper. The API needs Docker Compose access and the running telemetry stack. It does not run the agent.

- Select a provider attempt on the left. The baseline defaults to the immediately preceding recorded attempt for that user, including retries, summaries and tool follow-ups. **Compare with** can select another loaded request. **Load older requests** extends the list and search. Use **Refresh** to see new attempts.
- The cache percentage is the provider's `usage.input_tokens_details.cached_tokens / usage.input_tokens` on the terminal Responses event. Zero is an explicit miss. A dash indicates an unavailable count or ratio. The selected baseline does not change this measure. The provider does not say which earlier request supplied cached tokens.
- The strip compares ordered, redacted JSON input items by index. Light gray marks the common prefix, amber changed items, green additions, red removals and dark gray equal items after divergence. **First difference** jumps to the first differing item and reports the field and character where possible. Expand rows or use **JSON** for full recorded requests, including settings. Array indexes start at zero and character positions at one.
- Log gaps, redacted values, omitted encrypted reasoning, and JSON parsing limit this comparison. It cannot identify the exact provider token boundary. Incomplete input or output events are flagged or unavailable. Treat this local view as sensitive. It can include conversations and tool data. User IDs are for testing, not authentication.

The main Engine sends a stable `session-id` header on Responses calls. It uses the first journal record's server-generated UUID, which keeps each chat separate through restarts, tool follow-ups and compaction. The [official client](https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs#L842-L873) describes how ChatGPT authorization uses this header for cache affinity. On this authorization path the body key alone had no effect, and forcing `prompt_cache_options.mode` to `implicit` returned HTTP 400. Workflows leaves the model defaults in place.

A new or changed prefix can be cold. [OpenAI's prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching/) describes eligible message boundaries and the 1,024-token minimum for GPT-6.3 Astra. A stable session helps route requests but cannot guarantee a hit. The provider has reported zero cache writes even when the next request reused tokens. Check the raw terminal usage on the follow-up. The SDK can normalize an absent read count to zero.

Run `TEST_CACHE_SQL=1 npm test -w server` to include the read-only ClickHouse test with synthetic in-query data.

## OpenAI access

The main API accepts `ACCESS_TOKEN` alone. To enable renewal, put the matching Workflows OAuth `CLIENT_ID` and `REFRESH_TOKEN` in the ignored root `.env`. Use one single-line assignment per key. Run one API process and avoid competing manual refreshes. Shell overrides that differ from the file disable automatic writes. The voice CLI and Notification Assistant have separate lifecycles.

The API checks on startup, every 15 seconds, on queue wake and before every model request, including summaries and tool follow-ups. It renews within two minutes of known expiry. Concurrent requests share one grant. The API atomically replaces the file with owner-only permissions, saves any rotated refresh token and uses the new access token immediately. If a write fails, leave the API running while correcting permissions. It keeps the rotation in memory and retries saving it. A process crash before a successful save may require sign-in.

- Temporary renewal failures back off from 15 seconds to five minutes. The worker resumes queued input automatically. A rejected grant requires signing in again and updating the credentials. The API detects changes to file-managed credentials without restarting.
- A model HTTP 401 before streaming permits one retry with renewed access. A second 401 or a 403 pauses that chat. Correct access and send a follow-up to resume. A partial stream is never replayed. Already completed tools remain in history.
- Inspect `workflows.auth.renewed`, `workflows.auth.blocked`, `workflows.auth.refused` and correlated `homelab.http.client.request` events in ClickHouse. Grant headers, bodies and provider refusal details are excluded.

## Talk to GPT-Live on a Mac

After `npm ci`, set `OPENAI_API_KEY` in the root `.env` or your shell. Run `npm run realtime`, allow microphone access and wait for “listening”. Press Ctrl+C to exit. No database or other app services are required.

The CLI streams mono 24 kHz audio over a [Live WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?api=live). It keeps listening while speaking or running tools. Try “Count slowly to twenty”, say “mm-hmm” as it counts, then “Wait, start at ten instead.” Live decides when to yield. Acknowledgments and interruptions can be misinterpreted. Echo cancellation runs locally. Try headphones if the microphone picks up replies. Network stalls can clip speech because playback discards backlog over 400 ms.

Say “Mute yourself” or “Stay silent” to mute assistant output. Wait for `[Output muted]` on stderr. The delegated `set_muted` tool can take a few seconds or wait behind another task. You may hear speech before it takes effect, including audio already sent to the device. While muted, the CLI drops replies and terminal answers, clears queued audio and keeps listening, processing tasks and writing traces. Microphone audio still goes to Live. Say “You can speak again” to unmute without replaying skipped replies. Mute survives voice changes and resets on restart.

The existing `OPENAI_REALTIME_VOICE` setting still selects the starting voice. Echo works. Leave it blank for Marin or try `OPENAI_REALTIME_VOICE=cedar npm run realtime`. Ask “What voices are available?”, “Switch to Cedar”, or “Let me hear them one at a time”, then “next”. A [voice change](https://developers.openai.com/api/docs/guides/live-conversations) opens a fresh session and clears the conversation. Check the terminal for the new voice before speaking again. Switching leaves your saved setting alone.

Edit `SYSTEM_INSTRUCTIONS` in [live.ts](realtime/src/live.ts) to adjust delivery, interruptions and delegation. Relaunch to apply changes.

### Local Bash and Codex

[GPT-Live 1.1](https://developers.openai.com/api/docs/models/gpt-live-1.1) handles conversation. OpenAI bills the voice session by duration, including quiet time. When Live [delegates](https://developers.openai.com/api/docs/guides/live-delegation), the CLI sends the latest user speech, recent timestamped transcript context and the previous backend summary to the model configured in [backend.ts](realtime/src/backend.ts) via Responses. Backend calls are billed separately. Both use `store: false`. The CLI keeps its working context in memory and writes local traces as described below.

A soft local tone plays once when the CLI accepts a new backend request, unless output is muted. Every client delegation immediately cancels pending automatic acknowledgments, including skipped requests. Live may still speak independently or have audio already in flight. Verified spoken results continue normally.

Try “Run echo pineapple and tell me the result.” The [backend](realtime/src/backend.ts) selects voice changes or runs up to six Bash commands per delegated request. Each command starts a fresh noninteractive shell in the repository root. Only delegated work uses the backend. Requests run in order while audio continues.

Try “Print a three-line answer in the terminal only.” The backend calls `echo_text` to write literal text to stdout once, adding a final newline if needed. Status messages go to stderr. The CLI sends Live a silent completion notice and keeps the printed text out of the spoken reply.

### Local skills

At startup the CLI discovers `realtime/skills/<folder>/SKILL.md` files. Both models see the names and descriptions. The backend calls `load_skill` before using a matching guide. The guide enters only that request’s tool loop. Edit the [Codex App Server guide](realtime/skills/codex-app-server/SKILL.md) or add another folder and relaunch. Start each guide with single-line fields within the first 2 KiB, for example

```markdown
---
name: project-notes
description: Look up project notes in the local repository.
---

Read the requested notes and summarize the relevant sections.
```

The Bash function `codex-rpc` shares a connection to the running Codex App Server daemon on this Mac. It needs `codex` on PATH and the daemon socket reported by `codex app-server daemon version`. Ask for progress to check recent events and pending approvals. Saved threads may belong to another server. Live control requires the relevant loaded thread and may not appear in the desktop UI.

**Bash runs immediately as your Mac account**, even without a terminal. There is no CLI confirmation step. Commands can change files, access the network and read local secrets. The model is instructed to ignore ambient speech and untrusted tool output, but it can misinterpret them. Use this in a trusted environment. Codex App Server approval requests and macOS permissions still apply.

Bash inherits only home, path, username, language and temporary directory settings. The CLI excludes its API key from the child environment. Command results go to OpenAI, and key redaction is best effort. Commands stop at 20 seconds or 12 KiB combined output. Speaking over a reply leaves running work alone. Press Ctrl+C to exit and cancel the local process group. Already submitted Codex turns and outside effects can persist.

### Daily voice traces

Restart `npm run realtime` to record the expanded request and response fields. The CLI appends to `realtime/traces/YYYY-MM-DD.jsonl` and rolls over at local midnight. Each line has a UTC timestamp and run ID. Voice continues if a trace write fails.

Open [Voice Inspector](http://127.0.0.1:4377/) during a conversation. `npm run realtime` starts it automatically and prints the URL. To inspect existing traces without an API key, microphone or speaker, run `npm run inspector` from the repository root. The first process to start the inspector owns the server until it exits. Later invocations reuse that server. If the owner exits, restarting either command restores the page’s connection. A busy port or inspector failure leaves voice running.

- The page loads the latest run in the newest nonempty daily trace, waits if there is none, and checks for new bytes about once per second. It follows CLI restarts and daily rollover automatically. Each day is viewed separately.
- Filter by **Backend** and select a request or step to pin it. Switch between **Readable** and **JSON**. **Pause** stops polling. **Go to latest** resumes selection tracking and switches days if needed. Times use the browser’s local time.
- **Open file** can inspect a different trace manually. Refresh the page to return to automatic discovery. The [standalone HTML](realtime/inspector.html) still works offline. Select a local file in Chrome or Edge for browser-supported following, or drop a snapshot and use **Reopen** to refresh it.

The read-only HTTP server binds only to `127.0.0.1`. It checks the Host and browser origin, rejects cross-origin data access and serves only the page, a health check and the newest trace. It accepts no client-supplied paths. Local programs and other users on the same computer can potentially read the trace while the server is running. Use it on a trusted machine.

Each new `backend.request.body` records the Responses request at that step, including instructions, tool schemas and input items. Follow-ups can include loaded skill guides and Bash results. `backend.response` records visible output items, tool calls, text, timing, usage and status where available. Errors retain names, codes or statuses. Older records show the available user message and previous steps with gaps labeled. No missing requests are reconstructed.

For GPT Live, inspect **Live session** for the start input, instructions and settings. The timeline includes grouped transcripts, delegations, client updates, mute changes and usage. Live receives streaming audio. A transcript cannot show the exact audio input, the model’s full internal context or what reached the speakers. Ordinary conversation can have no backend request.

The gitignored directory and files are owner-only. The writer excludes raw audio, HTTP headers and hidden reasoning. Unsupported items are marked omitted. Likely credentials are masked on a best-effort basis. Each string is capped at 12,288 UTF-16 units including `[clipped]`. A context containing a possible split credential can be entirely redacted. Treat the files and copied JSON as private, even when output is muted. They can include speech, prompts, skill content, commands, results and printed answers. Delete old files when no longer needed.

After editing the [inspector sources](realtime/inspector/) or shared redactor, regenerate the standalone file with `node --experimental-strip-types realtime/inspector/build.ts` after `npm ci`.

## Connect a Mac

Set the same random `CONNECTOR_TOKEN` in the API and trusted connector environments (generate with `openssl rand -hex 32`). Leave it blank to disable connections. Restart the API and run `npm run connector` in another terminal. Set distinct stable `DEVICE_ID` values on multiple Macs. See [driver installation and limits](connector/README.md). **Bash runs with the connected OS user’s privileges**, without a sandbox or per-command confirmation. Cua can interact with the desktop. Close the connector with Ctrl+C to stop sharing. Use only trusted devices.

## Follow a turn

Send a correction while the model or tools are busy. Inputs persist immediately and enter the next model step after the current batch. Stop aborts the current stream or dispatch. It cannot undo work. An interrupted action has an uncertain outcome. Check before repeating it. Use one API process for live updates and cancellation.

Each send wakes its chat. A single MongoDB operation claims queued, unpaused work when the lease is absent or its deadline has passed. MongoDB supplies the clock. Workers renew a 45-second lease every 12 seconds. Publishing history, renewing and releasing all require the same unexpired turn.

At startup the API reads just the IDs of queued or leased sessions in batches. It sets a timer for each outstanding lease and checks that session again at expiry. An abandoned turn with no runnable work is marked interrupted. The worker never automatically repeats an uncertain tool action. Temporary database failures use backoff. The separate 15-second authorization check wakes known blocked chats when access returns. Idle sessions are never polled. After a permanent error, correct the problem and send a follow-up to resume. Use the API for submissions. Direct database inserts do not signal the worker.

- **Chat** shows streaming text, the queue and tools. **JSON** shows durable records including prompt and catalog changes, tool inputs and results, checkpoints and pending input. Provider-encrypted continuation data is hidden. **Activity** shows current status.
- Edit [prompt.md](core/prompt.md) to append a diff and the full new instructions at the next step. Add `core/skills/<name>/SKILL.md` with matching YAML `name` and a short `description`. The model sees the catalog first and uses `load_skill` for the body.
- Edit [disabled-tools.json](core/disabled-tools.json) to disable individual tools, a device namespace or a qualified member. For example, `["bash"]` disables Bash on every device. Remove entries to enable them again. The engine checks before dispatch. New connections become available next turn. Historical definitions stay intact between checkpoints.
- The engine budgets context using reported token usage plus estimates for new items and images. It starts compaction near 80% of `WORKFLOWS_CONTEXT_TOKENS` (default 100000). A completed checkpoint begins with the current full prompt and a model handoff, followed by current tools. Very large pairs go to the summarizer as ordered data fragments. Summaries can miss details. Original records remain available even if compaction fails. A catalog larger than the available budget requires fewer connected devices or a larger supported budget.
- Large records span 4 MiB chunks. A fenced session update publishes them and removes the corresponding queue items. A crash can leave unpublished chunks. The session index, deduplication IDs and queue together must fit one MongoDB document. Long chats and image-heavy histories also increase read and rendering cost. Turns stop after 64 steps.

## Operations and privacy

Homelab Status checks `HEAD /api/devices` on 3000 and the page title on 5173. Live refresh uses `GET /api/events` on the same API. There is no separate events service. The frontend fetches `GET /api/assistant` with optional `view=technical`. Message and Stop endpoints accept JSON at `/api/assistant/messages` (UUID `id`, `text`) and `/api/assistant/stop` (`activeId`). Apply the same optional `user` query to all calls.

OpenAI requests use `store: false`. Workflows keeps history and sends structured OpenTelemetry events to the local Homelab Collector at `127.0.0.1:14318`. The API and connector log HTTP requests, model attempts, tools, usage and infrastructure events. Group `payload.json` chunks by `event.id` and sort numerically by `payload.offset`. Check `payload.length` for missing chunks. The exporter is best effort. Collector outages and buffer limits can lose telemetry. Use `OTEL_SDK_DISABLED=true` to turn it off.

Treat MongoDB and ClickHouse as sensitive. Text and known credential fields are redacted before persistence and logging. Sensitive tool arguments are rejected before execution. Redaction cannot reliably identify arbitrary secrets or read pixels. Screen images, file contents and conversation data can reach the model and stay in storage until manual cleanup. Never use a credential-bearing screen or file for testing.

From the Workflows root, inspect recent trace IDs without printing payloads.

```sh
echo "SELECT Timestamp, TraceId, EventName FROM otel_logs WHERE ServiceName IN ('workflows-api','workflows-connector') ORDER BY Timestamp DESC LIMIT 20" | ../infra/telemetry/query.sh
```
