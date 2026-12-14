# Workflows

A TypeScript lab for building AI agents and experimenting with different clients. The original [loop](core/src/design/agent.ts) and CLI belong to the owner. See [AGENTS.md](AGENTS.md) before editing core.

## Run locally

Use Node 22.22+ and npm. Run `npm ci` from the repository root. Keep your existing root `.env`. For a fresh checkout, copy [.env.example](.env.example) to `.env` and supply an access token accepted by the core OpenAI adapter for `gpt-6.3-astra`.

Start MongoDB locally or set `MONGODB_URI` to a reachable instance. `MONGODB_DB` selects the database and defaults to `workflows`. The app uses the `threads` collection. Choose a dedicated database for experiments.

Each user has one personal assistant. Both local services read `ASSISTANT_USER_ID` from the environment. It defaults to `egor`, matching the CLI. This is a local development identity. There is no login or user selector.

Run `npm run dev` and open [the assistant](http://127.0.0.1:5173). Every tab resumes the same conversation, including after a restart. Try “What time is it?” and expand the tool call. The existing CLI is available with `npm run chat` and keeps its own in-memory history.

Switch between **Chat** and **Technical** in the header. Technical shows a separate JSON block for each stored provider item and pending message, including developer instructions, tool definitions, calls and results. **Activity** shows the model, tools, assistant status, live sync and up to three recent tool calls.

| Command                               | Runs                                                      |
| ------------------------------------- | --------------------------------------------------------- |
| `npm run web`                         | React client and Vite proxy on 5173                       |
| `npm run api`                         | Fastify API and loop worker on 3000                       |
| `npm run notifications`               | Server-sent events on 3001                                |
| `npm run typecheck` / `npm run build` | All three workspaces                                      |
| `npm test`                            | Integration tests with real MongoDB and a simulated model |

Tests start a disposable local `mongod` from your PATH. Alternatively set `TEST_MONGODB_URI` in the shell to a test server where you can create and drop a randomly named database. Tests ignore the project's `.env`.

## Follow a turn

1. [The client](frontend/src/Composer.tsx) creates a UUID for the message. [The API](server/src/http.ts) validates its text and returns 202 once MongoDB accepts it. Retries reuse that message ID.
2. [The assistant](server/src/assistant.ts) calls `LlmLoop.wakeUp(userId, connectors)`. The existing `leaseMainThread` returns the user ID as the main thread key. The [MongoDB adapter](core/src/db/mongodb/mongo-storage.ts) leases that key so simultaneous sends run in order. It removes the first queued message in the same write that appends the input.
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

## Boundaries

This is a loopback-only app for one configured user per deployment. All clients connected to it share that user's assistant. The core can log provider errors with request context. The UI receives completed items, without token-by-token streaming.

The conversation continues without automatic resets. For now, the loop sends the full history to the model, and each user's history and queue must fit in one MongoDB document (16 MiB). Model context limits also apply. Compaction, summarization and sub-agent threads are future work.
