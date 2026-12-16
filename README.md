# Workflows

A TypeScript lab for building AI agents and experimenting with different clients. The original [loop](core/src/design/agent.ts) and CLI belong to the owner. See [AGENTS.md](AGENTS.md) before editing core.

## Run locally

Use Node 22.22+ and npm. Run `npm ci` from the repository root. Keep your existing root `.env`. For a fresh checkout, copy [.env.example](.env.example) to `.env` and supply an access token accepted by the core OpenAI adapter for `gpt-6.3-astra`.

Start MongoDB locally or set `MONGODB_URI` to a reachable instance. `MONGODB_DB` selects the database and defaults to `workflows`. The app uses the `threads` collection. Choose a dedicated database for experiments.

Each user has one personal assistant. Both local services read `ASSISTANT_USER_ID` from the environment. It defaults to `egor`, matching the CLI. This is a local development identity. There is no login or user selector.

Run `npm run dev` and open [the assistant](http://127.0.0.1:5173). Every tab resumes the same conversation, including after a restart. Try “What time is it?” and expand the tool call. The existing CLI is available with `npm run chat` and keeps its own in-memory history.

Switch between **Chat** and **JSON** in the header. The JSON view shows a separate block for each stored provider item and pending message, including developer instructions, tool definitions, calls and results. **Activity** shows the model, tools, assistant status, live sync and up to three recent tool calls.

| Command                               | Runs                                                      |
| ------------------------------------- | --------------------------------------------------------- |
| `npm run web`                         | React client and Vite proxy on 5173                       |
| `npm run api`                         | Fastify API and loop worker on 3000                       |
| `npm run notifications`               | Server-sent events on 3001                                |
| `npm run connector`                   | Share this Mac with the assistant until you stop it       |
| `npm run realtime`                    | Talk directly to OpenAI Realtime from the terminal        |
| `npm run typecheck` / `npm run build` | All workspaces                                            |
| `npm test`                            | Integration tests with real MongoDB and a simulated model |

Tests start a disposable local `mongod` from your PATH. Alternatively set `TEST_MONGODB_URI` in the shell to a test server where you can create and drop a randomly named database. Tests ignore the project's `.env`.

## Talk to Realtime on a Mac

After `npm ci`, set `OPENAI_API_KEY` in the root `.env` or your shell and run `npm run realtime`. Allow your terminal to use the microphone. The CLI cancels speaker echo locally. If you see “Speech detected during playback” while you are silent, try headphones to isolate the microphone from the speakers. When you see “listening”, speak naturally, pause for a reply, or interrupt by speaking again. Press Ctrl+C to stop.

Ask “What voices are available?”, “Switch to Cedar”, or “Let me hear them one at a time”. Say “next” after each sample. The `switch_voice` tool starts a fresh session and the new voice introduces itself. Conversation history resets on each switch. Your saved starting voice stays the same.

To choose a [built-in Realtime voice](https://developers.openai.com/api/docs/guides/realtime-conversations), set `OPENAI_REALTIME_VOICE` in the root `.env` or run `OPENAI_REALTIME_VOICE=cedar npm run realtime`. Leave it unset to use the model default. The CLI displays the active voice when it starts.

Edit `SYSTEM_INSTRUCTIONS` near the top of [realtime/src/main.ts](realtime/src/main.ts) and relaunch to experiment with the system prompt. It applies to every voice.

The [standalone CLI](realtime/src/main.ts) streams the default microphone to [`gpt-realtime-2.1`](https://developers.openai.com/api/docs/models/gpt-realtime-2.1) and plays replies through the default output. It uses [semantic turn detection](https://developers.openai.com/api/docs/guides/realtime-vad). No database or app services are required. API usage is billed to your project.

### Local Bash and Codex

Try “Run pwd, then list the last three Codex threads for this project.” The voice model can call `bash` up to six times per spoken request. It gets stdout, stderr and exit status. Each command starts a fresh noninteractive Bash in the repository root. The [local skill](realtime/skills/codex-app-server/SKILL.md) loads alongside `SYSTEM_INSTRUCTIONS` for every connection, including voice switches.

The Bash function `codex-rpc` shares a connection to the running Codex App Server daemon on this Mac. It needs `codex` on PATH and the daemon socket reported by `codex app-server daemon version`. Ask for progress to check recent events and pending approvals. Saved threads may belong to another server. Live control requires the relevant loaded thread and may not appear in the desktop UI.

**Bash runs immediately as your Mac account**, even without a terminal. There is no CLI confirmation step. Commands can change files, access the network and read local secrets. The model is instructed to ignore ambient speech and untrusted tool output, but it can misinterpret them. Use this in a trusted environment. Codex App Server approval requests and macOS permissions still apply.

Bash inherits only home, path, username, language and temporary directory settings. The CLI excludes its API key from the child environment. Command results go to OpenAI, and key redaction is best effort. Commands stop at 20 seconds or 12 KiB combined output. Speaking over a command or pressing Ctrl+C cancels the local process group. Already submitted Codex turns and outside effects can persist.

## Connect a Mac

1. Set `CONNECTOR_TOKEN` in the ignored root `.env` on the API host. Generate a random value with `openssl rand -hex 32`. An empty value disables connectors. Start or restart `npm run dev`.
2. On each trusted Mac, install dependencies with `npm ci`. If the API runs elsewhere, give that Mac its own root `.env` with just the same `CONNECTOR_TOKEN`, the remote `CONNECTOR_URL` and optional device settings. Keep provider and MongoDB credentials on the API host.
3. In macOS **System Settings → Privacy & Security**, allow the terminal running the connector to use **Screen & System Audio Recording** and **Accessibility**. Reopen the terminal if prompted.
4. Run `npm run connector` in a separate terminal. Check **Activity → Connected devices** in the web app. Ask “Which devices are connected?” or “Take a screenshot on Office Mac and describe the active window.” Stop sharing with Ctrl+C.

The connector defaults to `ws://127.0.0.1:3000/api/connector` and uses the hostname for its name and ID. Set `DEVICE_NAME=Office Mac` and `DEVICE_ID=office-mac` to override them. Use a unique, stable ID per device. Duplicate connections with the same ID are refused. Each connector opens an outbound WebSocket, retries after disconnects and needs no inbound port.

For a remote API, set e.g. `CONNECTOR_URL=wss://assistant.example.com/api/connector`. Forward the WebSocket upgrade and Authorization header for that path to the API on port 3000. Use a single API process because it owns the live sockets. **Keep the web app, HTTP API and event stream private or behind an authenticated proxy.** The shared token authenticates connectors only. Anyone who can send the assistant a message can ask it to control connected devices. All trusted connectors share one identity for this prototype.

The model can call `list_devices`, then `computer_use` with a device ID and one [action](connector/src/protocol.ts). The [Mac driver](connector/src/mac.ts) supports main-display screenshots, pointer movement, left/right/double clicks, vertical scrolling, Unicode typing and key combinations. Coordinates use the returned image size, with the origin at the top left. The [server](server/src/deviceTools.ts) sends screenshot pixels to the model on the next request only. The thread stores screenshot metadata, tool arguments (including typed text) and responses. Avoid sensitive content. A timeout or disconnect can leave an action's outcome unknown. The server never queues it for reconnection.

## Follow a turn

1. [The client](frontend/src/Composer.tsx) creates a UUID for the message. [The API](server/src/http.ts) validates its text and returns 202 once MongoDB accepts it. Retries reuse that message ID.
2. [The assistant](server/src/assistant.ts) calls `LlmLoop.wakeUp({ tools }, connectors, userId)`. Each caller chooses its tools explicitly. The CLI and server use `LlmLoop.baseTools()` for the clock. The server adds device tools when connectors are enabled. The existing `leaseMainThread` returns the user ID as the main thread key. The [MongoDB adapter](core/src/db/mongodb/mongo-storage.ts) leases that key so simultaneous sends run in order. It removes the first queued message in the same write that appends the input.
3. The adapter stores provider items, including tool calls and results. It buffers synchronous status callbacks until the worker releases the lease. The worker then checks for more input. Recovery checks only this user's lease on startup and every 15 seconds. An expired lease marks an interrupted turn failed. Already consumed requests are never automatically resent to the provider.
4. Each visible write increments a revision. [The notification process](server/src/events.ts) checks the user's revision every 750 ms while clients are connected. Clients refresh on changes and reconnects. They fall back to periodic reads while disconnected.

## Add another frontend

Use [the JSON types](server/src/contract.ts) and proxy these paths as in [Vite](frontend/vite.config.ts). Clients need no database credentials, provider SDK, user ID, or thread ID.

| Request                             | Result                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET /api/assistant`                | Current conversation, setup, status and revision. An unused assistant returns an empty list of entries. |
| `GET /api/assistant?view=technical` | The same snapshot with `raw.items` and `raw.queue` in storage order.                                    |
| `POST /api/assistant/messages`      | Send JSON `{"id":"<message UUID>","text":"Hello"}`. The first message starts the history.               |
| `GET /api/events`                   | EventSource sends `null` on connection and a revision number when the conversation changes.             |
| `GET /api/devices`                  | Returns `enabled` and the current `devices` list with IDs, names, platforms and tools.                  |

## Boundaries

This is a loopback-only app for one configured user per deployment. All clients connected to it share that user's assistant. The core can log provider errors with request context. The UI receives completed items, without token-by-token streaming.

The conversation continues without automatic resets. For now, the loop sends the full history to the model, and each user's history and queue must fit in one MongoDB document (16 MiB). Model context limits also apply. Compaction, summarization and sub-agent threads are future work.
