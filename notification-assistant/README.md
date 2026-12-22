# Notification Assistant

One ongoing personal chat with a server-side event queue, a built-in read-only Linear listener and explicit alerts. This is its own npm project. It shares the main Workflows server’s OpenAI authorization and keeps its own conversation, queue, integrations and database.

## Run locally

Use Node 22.18+ and MongoDB. From the Workflows root run

```sh
cd notification-assistant
npm ci
npm run build
npm start
```

Open [the assistant](http://127.0.0.1:4388/). One Node process serves the page, processes events and runs integration listeners. Closing a tab leaves the server running. Ctrl+C stops a foreground server. Rebuild after editing. There is no automatic login or machine-start service.

1. Chat uses the same server-side `ACCESS_TOKEN` as the main Workflows app. A process value takes precedence over the ignored Workflows root `.env`. No separate OpenAI key is needed. The default is `gpt-6.3-astra`. Settings retains the model override and Linear controls. A legacy default of `gpt-4.1-mini` moves to the shared default. A previous assistant-specific OpenAI credential is ignored and dropped on the next settings save.
2. Add a [Linear personal API key](https://linear.app/developers/graphql) with read access. Turn on the Linear switch and save. You can also ask the assistant to turn the integration on or off once configured. Activity and Settings show listener status. No public callback, script or account writes are needed.
3. Tell the assistant which events matter. An explicit `request_attention` call raises a persistent banner and tab count. **Got it** acknowledges the alert even if its associated chat reply is empty. Reading or sending messages does not dismiss it. Allow browser notifications in Settings for a native alert with the reason. This can show private text on the lock screen. The page must be open for browser notifications. Background tabs may be throttled. Outstanding alerts are shown again on reconnect.
4. Activity includes event text, tool names and failed or quiet turns. The page refreshes about every 2.5 seconds, plus on focus or reconnect. Older turns can be loaded in batches of 50.

## Runtime and privacy

- Default MongoDB URI is `mongodb://127.0.0.1:27017`. Supply `ASSISTANT_MONGODB_URI` through the process environment for a different server. The database name is always `workflows_notification_assistant`. Use an account scoped to it. Keep MongoDB private. The Linear key is write-only in the UI and stored with AES-256-GCM using a random local key in ignored `.private/key`. Preserve this key separately when moving or restoring the database. Chat, script definitions, checkpoints, tool records and events are ordinary MongoDB data. Never put credentials in chat or script source.
- The HTTP server accepts loopback only, checks Host, Origin and a custom API header, and serves local assets. It assumes a trusted single-user machine. Local processes can access the API. For a remote host run under a dedicated user with a process supervisor and connect via `ssh -N -L 4388:127.0.0.1:4388 your-host`. Keep the same forwarded port when changing `ASSISTANT_PORT`. Do not expose this unauthenticated service publicly.
- Once configured, OpenAI receives conversation context, notifications, summaries and applicable tool data for inference. The AI SDK uses the streaming OpenAI Responses endpoint at `https://api.openai.com/v1/responses` with `store: false` for chat and summaries. OpenAI credentials are never saved in the assistant database or sent to the browser. Provider billing and retention rules still apply. Quiet checks never call the model. Each new event can use multiple model steps, even if the model chooses to stay quiet. Missing, expired or refused shared access pauses new turns without draining the queue. Refresh access in Workflows. The assistant picks up root file changes automatically. If using a process environment override, restart the assistant with the updated value. A refused request after a tool step stays failed to avoid replaying effects. The assistant does not renew credentials itself.
- MongoDB stores events by stable ID, ordered by sequence. One worker claims one turn at a time. A 30-second database lease prevents a second active server. After a crash wait for the lease to expire. Pending events resume. Interrupted turns are marked failed to avoid blindly replaying side effects. Send a follow-up to continue. The Vercel AI SDK loop allows up to eight steps. Above roughly 44,000 serialized characters it summarizes older complete turns, retaining all original records in MongoDB. Summaries are lossy. The most recent tool calls and results remain paired.
- Linear uses `notificationCreated` on `wss://api.linear.app/graphql` with `graphql-transport-ws`. Connection acknowledgment confirms the transport. Receipt of an event confirms delivery. On disconnect or rejection the server checks personal notifications over HTTPS and retries the socket after about a minute. Repeated HTTP failures back off up to 16 minutes. Checks look back at most 20 minutes, fetch the newest 50 and discard anything before activation. Events can be missed during downtime, clock skew or bursts. The app does not backfill existing inbox history. Turning the integration off stops listening and keeps previously accepted events. An authenticated end-to-end check requires your own key and a new personal notification.

## Experimental code mode

**Off by default, untested.** Linear works independently. Leave this off until you are ready to evaluate isolation and cost. Opt-in requires `ASSISTANT_CODE_MODE=1`, Docker with the gVisor `runsc` runtime, and `ASSISTANT_SANDBOX_IMAGE` set to a trusted, already installed Node 22 image pinned as `node@sha256:<64 lowercase hex digits>`. No image pulls, host execution fallback, host mounts, raw keys or direct network access are provided. A missing runtime prevents execution. The host supervisor has Docker privileges. Run only on an appropriately isolated machine.

The model gets tools for connection discovery, script listing and inspection, create/edit, pause/resume, run once and deletion. Scripts are ES modules with a default async function receiving `{ checkpoint, save, emit, request, sleep }`. Await each operation. The only broker operation is `request("linear", "inbox")`, available when Linear is enabled. It returns up to ten recent notification descriptions. Checkpoints are per-script strings hidden from script inspection. Emitted text enters the same agent queue as new Linear events.

The supervisor limits concurrency to four workers, one per name. Scheduled intervals are 60–86,400 seconds after completion. Scheduled and one-off runs have 45 seconds. Continuous workers should loop and sleep. They recycle after an hour. The sandbox limits memory, CPU and process count. Per worker per minute the broker allows 30 total operations including up to five events and four requests. Syntax errors return to the calling model. Setup, API and runtime errors use bounded redacted reports, increasing retry delays and automatic pause after five consecutive failures. A failure turn may edit only its own active failed script. Review before enabling. Resource limits do not constitute a spending cap.

## Verify without personal data

`npm run typecheck`, `npm run build`, `npm test` and `npm run test:browser`. Tests use an isolated temporary mongod, simulated provider and Linear responses, and a fresh headless Chrome profile with synthetic data. Set `CHROME_PATH` if Chrome is outside its standard macOS location. Browser screenshots go to the OS temp folder. These tests never execute guest scripts.
