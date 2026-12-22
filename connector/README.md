# Cua on a connected Mac

The connector opens an authenticated WebSocket to the main Workflows server. The Mac side runs [Cua Driver](https://cua.ai/docs/cua-driver) via MCP. Use the API and connector from the same checkout. Each registered device gets a separate model tool namespace.

## Setup

1. On macOS 14 or later, use Node 22 and run `npm ci` in the Workflows root. Configure the existing [connector token and WebSocket URL](../README.md#connect-a-mac).
2. Use the [official Cua Driver CLI](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.83.0). The tested version is **0.83.0**. On this Mac the app is already installed privately in `connector/.cua-driver/`. For a clean Mac, either put `cua-driver` on PATH, set `CUA_DRIVER_PATH` to its absolute executable path in the ignored root `.env`, or use the local install below. The override takes priority over the local installation, which takes priority over PATH.
3. Start the API and web app with `npm run dev`. In a separate terminal run `npm run connector`. Check **Activity → Connected devices**. Only share a trusted Mac with a private, authenticated deployment. Anyone able to use this chat can request actions.
4. Some tools require **Accessibility** or **Screen & System Audio Recording** permissions for the host running the connector. If needed, check macOS System Settings → Privacy & Security, then reopen that host. The connector does not request permissions or run a permission check on startup. The model can explicitly call Cua’s `check_permissions`.
5. Try “Inspect Calculator on this Mac and tell me what is displayed.” Stop sharing with Ctrl+C. The connector owns its private socket, driver and session, and closes them on disconnect. No separate MCP configuration or login service is needed.

### Local installation on Apple Silicon

From the repository root, with no existing `connector/.cua-driver` directory, run the following in a subshell. This verifies the pinned release archive and its app signature. Intel Macs need the corresponding x86_64 archive and checksum from the release.

```sh
(
  set -e
  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  curl -fLsS https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.83.0/cua-driver-rs-0.83.0-darwin-arm64-cli.tar.gz -o "$archive"
  echo "79e8090870851a69b32f9c203bc34c755e3a90f3fddf50c9227af1d946b7cd86  $archive" | shasum -a 256 -c -
  mkdir connector/.cua-driver
  tar -xzf "$archive" -C connector/.cua-driver --strip-components 1
  codesign --verify --strict connector/.cua-driver/CuaDriver.app
  connector/.cua-driver/CuaDriver.app/Contents/MacOS/cua-driver --version
)
```

## Native MCP tools

The connector uses [Cua’s MCP integration](https://cua.ai/docs/cua-driver/guides/connect-your-agent) with a private `serve --embedded --no-automation-prompts` daemon. It reads the MCP initialization instructions and all pages of `tools/list`. It refreshes the catalog on reconnect, including after a tool-list change notification. The model gets the driver’s names, descriptions and input schemas unchanged. OpenAI function definitions use `strict: false` so native optional fields stay optional. The standard time tool remains available. The full catalog consumes context on every model call. A minimal test with 60 tools on version 0.83.0 used about 30,100 input tokens.

- Set a unique `DEVICE_ID` and optional `DEVICE_NAME` on each Mac. The default URL is `ws://127.0.0.1:3000/api/connector`. Remote connections require `wss://`. Keep the API private. Only the bare owner chat receives device tools. Anyone able to use that URL can request actions as the Mac user.
- A turn captures the current device sessions. The model selects a namespace derived from device identity and the catalog, including driver instructions. Calls go only to that session. A disconnect fails the dispatch without retry or rerouting. Changed definitions create a new namespace next turn. Historical registrations remain immutable.
- `bash` runs on the selected connector in its working directory with a small inherited environment and the full OS account’s filesystem and network access. There is no confirmation gate. The command has no stdin. It defaults to 30 seconds, accepts up to 120 seconds and terminates above 1 MiB combined output. It returns stdout, stderr, exit code and termination reason. A detached descendant may survive cancellation.
- Each native call forwards its name and arguments once. The model chooses filters, session labels, targeting and delivery. Cua can provide guidance through `get_guide`. For ordered actions use native `run_steps`. Multiple independent tool calls are serialized on the connection. Each result remains associated with its own call ID.
- The full catalog is enabled by default. Use [disabled-tools.json](../core/disabled-tools.json) to deny individual tools. The driver can offer clipboard access, foreground input, app control, browser actions, recording, configuration changes and `run_script`. Cua and macOS still enforce their own permissions. Existing browser profile access requires the owner’s separate `CUA_ALLOW_EXISTING_PROFILE=1` opt-in on the Mac. Sharing a profile can expose other tabs and signed-in data.
- Each result stays in the model input, including full text, structured content, errors and supported images. MongoDB stores these along with scripts, typed text and replies. JSON exposes the full history. Use only with data suitable for persistence and repeated model requests. See [storage and context limits](../README.md#connect-a-mac).
- The agent is instructed to verify navigation using fresh active content or titles, including inside scripts. A delivered click can leave the view unchanged. The agent chooses any further actions explicitly. The connector never substitutes another click or retries a call.
- The connector accepts requests up to 4,100,000 bytes and the API accepts results up to 32 MiB. Provider context and image limits still apply. Cua requests time out after two minutes. On cancellation, timeout or connection loss a dispatched action may have run. Check its outcome before trying again.

## Checks

`npm run typecheck` and `npm test -w server` run the workspace checks and isolated server suite with a local test mongod. `TEST_CUA_DRIVER=1 npm test -w connector` also compares the installed driver's catalog to the serialized provider request with a simulated model response. This check reads tool definitions without controlling applications.
