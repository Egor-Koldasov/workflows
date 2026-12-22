# Workflows

A TypeScript lab for building AI agents and experimenting with different clients. The original [loop](core/src/design/agent.ts) and CLI belong to the owner. See [AGENTS.md](AGENTS.md) before editing core.

## Run locally

Use Node 22.22+ and npm. Run `npm ci` from the repository root. Keep your existing root `.env`. For a fresh checkout, copy [.env.example](.env.example) to `.env` and supply an access token accepted by the core OpenAI adapter for `gpt-6.3-astra`.

Start MongoDB locally or set `MONGODB_URI` to a reachable instance. `MONGODB_DB` selects the database and defaults to `workflows`. The app uses `threads` and the GridFS collections `threadResults.files` and `threadResults.chunks`. Keep all three together when backing up or restoring. Choose a dedicated database for experiments.

Each user has one personal assistant. Both local services read `ASSISTANT_USER_ID` from the environment. It defaults to `egor`, matching the CLI. This is a local development identity. There is no login or user selector.

Run `npm run dev` and open [the assistant](http://127.0.0.1:5173). The bare URL resumes the configured user’s conversation, including after a restart. Try “What time is it?” and expand the tool call. The existing CLI is available with `npm run chat` and keeps its own in-memory history.

For local testing, open [Alice](http://127.0.0.1:5173/?user=alice) and [Bob](http://127.0.0.1:5173/?user=bob) in separate tabs. Each ID has one persistent conversation, queue, live updates and Stop control. Tabs with the same ID share that conversation. A matching `ASSISTANT_USER_ID` opens the original chat. Other IDs are stored under `workflows:test:<id>` so unrelated database records remain untouched. Use one case-sensitive ID with 1–64 ASCII letters, digits, underscores or hyphens, beginning with a letter or digit. Invalid or repeated IDs are rejected.

This is a testing shortcut with **no authentication**. Anyone with access can select any test user or open the default chat. All users share the model account and connected devices. Keep this app private and use synthetic data for tests.

Switch between **Chat** and **JSON** in the header. The JSON view shows a separate block for each stored provider item and pending message, including developer instructions, tool definitions, calls and results. **Activity** shows the model, tools, assistant status, live sync and up to three recent tool calls.

| Command                               | Runs                                                      |
| ------------------------------------- | --------------------------------------------------------- |
| `npm run web`                         | React client and Vite proxy on 5173                       |
| `npm run api`                         | Fastify API and loop worker on 3000                       |
| `npm run notifications`               | Server-sent events on 3001                                |
| `npm run connector`                   | Share this Mac with the assistant until you stop it       |
| `npm run realtime`                    | Talk to GPT-Live 1.1 from the terminal                    |
| `npm run inspector`                   | Inspect voice traces without starting voice               |
| `npm run typecheck` / `npm run build` | All workspaces                                            |
| `npm test`                            | Integration tests with real MongoDB and a simulated model |

Tests start a disposable local `mongod` from your PATH. Alternatively set `TEST_MONGODB_URI` in the shell to a test server where you can create and drop a randomly named database. Tests ignore the project's `.env`.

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

1. Set `CONNECTOR_TOKEN` in the ignored root `.env` on the API host. Generate a random value with `openssl rand -hex 32`. An empty value disables connectors. Start or restart `npm run dev`.
2. On each trusted Mac, install dependencies with `npm ci`. If the API runs elsewhere, give that Mac its own root `.env` with just the same `CONNECTOR_TOKEN`, the remote `CONNECTOR_URL` and optional device settings. Keep provider and MongoDB credentials on the API host.
3. Install [Cua Driver and check its permissions](connector/README.md). The connector requires macOS 14+ and runs its own embedded Cua process. Restart both API and connector after upgrading the device protocol.
4. Run `npm run connector` in a separate terminal. Check **Activity → Connected devices** in the web app. Try “Inspect the Calculator window on this Mac and describe it.” Stop sharing with Ctrl+C.

The connector defaults to `ws://127.0.0.1:3000/api/connector` and uses the hostname for its name and ID. Set `DEVICE_NAME=Office Mac` and `DEVICE_ID=office-mac` to override them. Use a unique, stable ID per device. Duplicate connections with the same ID are refused. Each connector opens an outbound WebSocket, retries after disconnects and needs no inbound port.

For a remote API, set e.g. `CONNECTOR_URL=wss://assistant.example.com/api/connector`. Forward the WebSocket upgrade and Authorization header for that path to the API on port 3000. Use a single API process because it owns the live sockets. **Keep the web app, HTTP API and event stream private or behind an authenticated proxy.** The shared token authenticates connectors only. Anyone who can send the assistant a message can ask it to control connected devices. All trusted connectors share one identity for this prototype.

The model receives the connected driver’s complete native MCP catalog and initialization instructions. The [connector](connector/src/cua.ts) forwards the chosen name and arguments to Cua. **Activity → Tools** lists the active names. Full access includes foreground actions, clipboard, recording, scripts and configuration where permitted by Cua and macOS. Connect only a trusted device. See [setup and limits](connector/README.md).

A single connected Mac is selected automatically. To select a specific Mac, set `CUA_DEVICE_ID` on the API to its exact `DEVICE_ID` and restart the API. Without a selection, multiple connected Macs leave device tools unavailable. A turn stays bound to one connection even if another Mac connects or replaces it.

The [server](server/src/deviceTools.ts) appends Cua definitions and instructions when needed, then keeps the existing model input intact. Every later request includes prior results, even after a restart. **Screenshots, accessibility text, scripts, tool inputs and results can contain private information.** They are stored in MongoDB, visible in JSON and sent back to the model. Keep sensitive material out of scope. Old receipt-only entries remain as recorded. Their original contents cannot be recovered.

[History storage](server/src/history.ts) writes tool results of 8 KiB or more to GridFS before appending their location under the thread lease. The server restores the full result for model calls and JSON. Chat points to JSON for large results. A failed upload or missing result blocks the turn. A crash between upload and append can leave unreferenced files. The thread index, messages, queue and small items still share MongoDB's 16 MiB document limit.

The main chat has no automatic context compaction. Model input costs, storage, JSON view size and load time grow with history. Exceeding the provider context or storage limit can stop further turns. Workflows does not silently shorten history. A timeout or disconnect can leave an action's outcome unknown. The server never queues it for reconnection.

## Send a correction or stop a task

You can send while the assistant is working. Messages received during a tool call join its result in the next model request. An already running request cannot see new input. When it finishes without another tool step, queued messages start the next turn. A queued correction cannot undo a device action already dispatched.

Use the square **Stop current task** button beside Send to cancel the displayed turn. The API aborts the active provider request and disconnects an in-flight device action. The connector reconnects automatically. Check the device before retrying an uncertain action. Unsent follow-ups stay queued. After a crash, lease recovery can take up to about 75 seconds. An orphaned computer call receives an interrupted result when you continue.

If the configured access token has expired or the provider rejects authorization, refresh the Workflows credentials and restart the API. The worker leaves unanswered inputs queued and reports the access problem in chat.

## Follow a turn

1. [The client](frontend/src/Composer.tsx) creates a UUID for the message. [The API](server/src/http.ts) validates its text and returns 202 once MongoDB accepts it. Retries reuse that message ID.
2. [The assistant](server/src/assistant.ts) calls `LlmLoop.wakeUp({ tools }, connectors, userId)`. Each caller chooses its tools explicitly. The CLI and server use `LlmLoop.baseTools()` for the clock. The server adds device tools when connectors are enabled. The existing `leaseMainThread` returns the user ID as the main thread key. The [MongoDB adapter](core/src/db/mongodb/mongo-storage.ts) leases that key so simultaneous sends run in order. It removes only the queued IDs included in each input append, in that same write.
3. The adapter stores provider items, including tool calls and results. It buffers synchronous status callbacks until the worker releases the lease. The worker then checks for more input. Recovery checks only this user's lease on startup and every 15 seconds. An expired lease marks an interrupted turn failed. Already consumed requests are never automatically resent to the provider.
4. Each visible write increments a revision. [The notification process](server/src/events.ts) checks the user's revision every 750 ms while clients are connected. Clients refresh on changes and reconnects. They fall back to periodic reads while disconnected.

## Add another frontend

Use [the JSON types](server/src/contract.ts) and proxy these paths as in [Vite](frontend/vite.config.ts). Clients need no database credentials, provider SDK, user ID, or thread ID.

| Request                             | Result                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET /api/assistant`                | Current conversation, setup, status and revision. An unused assistant returns an empty list of entries. |
| `GET /api/assistant?view=technical` | The same snapshot with `raw.items` and `raw.queue` in storage order.                                    |
| `POST /api/assistant/messages`      | Send JSON `{"id":"<message UUID>","text":"Hello"}`. The first message starts the history.               |
| `POST /api/assistant/stop` | Send `{"activeId":"<current turn UUID>"}` from the latest snapshot. Stale IDs cannot stop a later turn. |
| `GET /api/events`                   | EventSource sends `null` on connection and a revision number when the conversation changes.             |
| `GET /api/devices`                  | Returns `enabled` and the current `devices` list with IDs, names, platforms and tools.                  |

## Boundaries

For the loopback API, append `?user=alice` to assistant reads, messages, Stop and `/api/events`. Use `?view=technical&user=alice` for JSON. Device discovery remains shared. The core can log provider errors with request context. The UI receives completed items, without token-by-token streaming.

The conversation continues without automatic resets. For now, the loop sends the full history to the model, and each user's history and queue must fit in one MongoDB document (16 MiB). Model context limits also apply. Compaction, summarization and sub-agent threads are future work.
