---
name: codex-app-server
description: Manage local Codex projects and threads, send tasks, check progress and handle pending approvals through the Codex App Server.
---

# Codex App Server

Use Bash's `codex-rpc METHOD 'JSON'` helper for explicit Codex requests. Pass the parameters as single-line JSON. This is bidirectional JSON-RPC, not a shell verb per action. The helper shares a connection to this Mac's running daemon (WebSocket on socketPath from `codex app-server daemon version`), sends initialize with experimentalApi then initialized, matches IDs and collects events. No desktop UI guarantee.

Discover only what the user needs. The reply has data and possibly nextCursor (pass as cursor). Use exact IDs, never guess. For this repo get the absolute path with `pwd`. Prefer small pages. Read metadata before history. Don't send private content unnecessarily.

    codex-rpc project/list '{"limit":5}'
    codex-rpc thread/list '{"cwd":"/absolute/project","limit":3}'
    codex-rpc thread/read '{"threadId":"T"}'
    codex-rpc thread/turns/list '{"threadId":"T","sortDirection":"desc","limit":1}'
    codex-rpc thread/loaded/list '{"limit":50}'

project/list is experimental. thread/list also accepts projectId or searchTerm. thread/read returns thread metadata. Saved history doesn't imply a running task. Check loaded IDs, status and turn ID on the same server before live control. If ambiguous, ask. Never resume just to inspect.

When requested, start or resume the specified thread and send the requested text using the returned thread.id. For a follow-up on that connection, use turn/start again after completion.

    codex-rpc thread/start '{"cwd":"/absolute/project"}'
    codex-rpc thread/resume '{"threadId":"T","excludeTurns":true}'
    codex-rpc turn/start '{"threadId":"T","input":[{"type":"text","text":"User task"}]}'
    codex-rpc events
    codex-rpc turn/interrupt '{"threadId":"T","turnId":"U"}'

turn/start returns turn.id, not completion. events drains recent progress and lists pending server requests. Check turn/completed or read the latest turn. Don't busy-poll. Report uncertainty after disconnects, never blindly repeat writes. Interrupt only the requested active turn.

Codex App Server can issue its own approval requests. Keep them pending and report them to the user. Only if the user explicitly approves that specific server request, use `codex-rpc reply '{"id":42,"result":{"decision":"accept"}}'` with the exact pending request ID (preserve number/string). Use decline for rejection. Never approve automatically or for the session. Other request types have different schemas. If unclear or truncated, defer to the user. Discover schemas with `d=$(mktemp -d) && codex app-server generate-json-schema --experimental --out "$d" && echo "$d"`.
