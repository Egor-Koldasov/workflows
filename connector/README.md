# Cua on a connected Mac

The original Workflows chat uses the same agent loop and outbound authenticated WebSocket. The Mac side runs [Cua Driver](https://cua.ai/docs/cua-driver) via MCP. Use the API and connector from the same checkout. The API refuses legacy physical-input connectors.

## Setup

1. On macOS 14 or later, use Node 22 and run `npm ci` in the Workflows root. Configure the existing [connector token and WebSocket URL](../README.md#connect-a-mac).
2. Use the [official Cua Driver CLI](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.83.0). The tested version is **0.83.0**. On this Mac the app is already installed privately in `connector/.cua-driver/`. For a clean Mac, either put `cua-driver` on PATH, set `CUA_DRIVER_PATH` to its absolute executable path in the ignored root `.env`, or use the local install below. The override takes priority over the local installation, which takes priority over PATH.
3. Start the API and web app with `npm run dev`. In a separate terminal run `npm run connector`. Check **Activity → Connected devices**. Only share a trusted Mac with a private, authenticated deployment. Anyone able to use this chat can request actions.
4. The embedded driver checks the host's **Accessibility** and **Screen & System Audio Recording** permissions without prompting. If missing, review them for your terminal or host in macOS System Settings → Privacy & Security. Reopen that host and restart the connector. macOS may additionally restrict capture or automation in specific apps.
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

## How targeting works

- `list_devices` shows connected devices. Each `computer_use` discovery action calls its matching Cua tool exactly once. `list_windows` passes the supplied app name or bundle ID unchanged. An empty string lists all windows. The model can separately request `list_apps` for names, bundle IDs, PIDs and running status. Both results use the 16,000-character observation limit. Verify window contents by inspection before reporting them. `inspect_window` takes the process ID and window ID. It returns a bounded accessibility view, a JPEG when available and an opaque single-use view ID. Use that ID for an element press, setting an accessible value, window-local screenshot coordinates, a scroll, text or a key combination. Reinspect to verify. A newer inspection of the same surface invalidates its previous view.
- For supported browser pages use `bind_browser`, then `inspect_tab` with the exact target and tab IDs. Each inspected tab has independent refs and view state. Use tab actions to click, type, scroll and navigate to HTTP(S) URLs. The connector serializes calls on each device. It does not launch a browser, expose arbitrary JavaScript or add parallel agents.
- Cua may require browser setup. Only if you intend to share an existing logged-in browser profile, set `CUA_ALLOW_EXISTING_PROFILE=1` locally and restart the connector. This grants the driver permission to attempt `prepare_browser` for that profile. It can expose signed-in data and other tabs. Browser compatibility, permissions and exact target matching still apply. A refused operation has no automatic fallback.
- The connector uses `serve --embedded --no-automation-prompts` plus an MCP client over a private Unix socket. The service owns Cua's native cursor. Window delivery is background only. App-specific behavior can still change focus or open a dialog. Some background hover and keyboard operations are unsupported. Never rely on a dispatched action as proof of success.
- Screenshots and accessibility data go to the model. UI contents are untrusted. Credentials, personal messages and sensitive applications should stay out of scope. The server retains ordinary tool arguments and metadata, and an assistant can quote observed text in its reply. Timeout or disconnect means the action may have run. Inspect before retrying.

## Checks

`npm run typecheck -w connector` and `node --import tsx --test server/test/{cua,devices}.test.ts` exercise the connector and model boundary without controlling a live desktop. The full server suite also requires a working MongoDB adapter and a local test mongod.
