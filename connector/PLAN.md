# A second computer-use tool for Workflows

Research and proposed experiments · 15 December 2026 · Based on `cf852ff`

**Keep `computer_use` unchanged. Build `computer_task` as a separate, opt-in tool.** The distinction is who decides the next action. In the current tool the main assistant decides every step. In the experiment it delegates a bounded goal to a controller that observes the screen, acts and verifies the result. Either implementation can evolve independently.

The new name is provisional. Start with separate trials. Offering both tools to the same model is an optional later experiment.

## What OpenAI has published

- **The model sees changes while actions run.** Skydive streams desktop video and can receive speech directly as audio tokens. OpenAI redesigned both the inference stack and the desktop software. In its comparison with the same model, OpenAI measured a 17× improvement in visual reaction time on Default and 26× on Fastest. For whole OSWorld 2.1 tasks it reports about 11 minutes down to 2 at similar accuracy. Those are different measurements. Neither predicts our speedup. [Launch and benchmarks](https://openai.com/index/meet-skydive/)
- **The model is GPT-6.1 Terra.** The system card describes two stages of synchronous review. Fast checks can escalate proposed actions to another reasoning system before execution. The product also offers intervention by mouse, keyboard and Stop. OpenAI cautions that some actions can continue during takeover. [System card, sections 10.1 and 10.4.2](https://deploymentsafety.openai.com/gpt-6-1-terra/skydive) · [Mac controls](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac)
- **The client has some public clues.** [AY Automate’s independent inspection](https://www.ayautomate.com/blog/openai-skydive) reports evidence of a separate signed Mac app, ScreenCaptureKit, WebRTC, H.264, Opus and references to remote pairing. It inspected one build without observing network traffic. Treat those as implementation clues. The pairing references establish neither a supported integration nor a launch plan. The model’s actual frame sampling, context management and action protocol remain undocumented.

### Can we plug Skydive into the connector?

I found no public Skydive endpoint, SDK, supported local control interface, waitlist or release date for third-party apps. OpenAI has announced Windows and wider regional availability. Its [product changelog](https://learn.chatgpt.com/docs/changelog) and [developer announcement](https://community.openai.com/t/meet-skydive-use-your-computer-at-the-speed-of-thought/1431315) describe desktop access. The [API changelog](https://developers.openai.com/api/docs/changelog) has no Skydive entry as of this review. Recheck those sources before building a custom media transport.

| Public option | What it gives us | Constraint for this app |
| --- | --- | --- |
| [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) | Image input, function calling and computer use | The public model page lists audio and video as unsupported. Selecting Terra alone cannot recreate Skydive. |
| [Responses computer tool](https://developers.openai.com/api/docs/guides/tools-computer-use) · [sample app](https://github.com/openai/openai-cua-sample-app) | Ordered actions in one `computer_call`, followed by a screenshot in `computer_call_output` | Our current adapter handles custom functions. Try native computer calls in a separate server experiment, translating only supported actions. |
| [Responses WebSockets](https://developers.openai.com/api/docs/guides/websocket-mode) · [steering](https://developers.openai.com/api/docs/guides/steering) | Persistent model connection, incremental turns and GPT-6 user corrections during generation | Steering cannot cancel an action already executing. Connection-local state can disappear with `store: false`. |
| [GPT-Live delegation](https://developers.openai.com/api/docs/guides/live-delegation) | Spoken interaction alongside a backend agent that can receive images and use tools | A useful voice option. The documented image path still requires backend turns. [Video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding) handles video files. |

Verify entitlement for each experiment with the app’s actual authentication method. Public API support does not establish access through the current subscription token. If the experimental backend is unavailable, report it and leave the current tool available for a separately requested run.

## Where the time goes today

The [Mac driver](src/mac.ts) launches `screencapture` and `sips` and reads a temporary JPEG for each screenshot. The [server tool](../server/src/deviceTools.ts) tells the model to request the next screenshot separately. Each request passes through the [main loop](../manual/src/design/agent.ts), MongoDB and the [provider](../manual/src/providers/OpenaiAdapter.ts), which submits the full stored history and waits for the completed response.

| Observed turn | Computer calls | Screenshot calls | Screenshot immediately after an input action |
| --- | ---: | ---: | ---: |
| Short | 7 | 4 | 3 |
| Long | 118 | 61 | 57 |

Read-only counts from the configured assistant on 15 December. Count a pair only when the stored sequence is a non-screenshot computer call, its tool result, then a screenshot call. The long trace could shrink from 118 to 61 computer calls if all 57 pairs collapse and behavior stays the same. This measures opportunity, not elapsed time or model cost. The same number of images might still be needed.

## Tool contracts

| | `computer_use` today | `computer_task` proposal |
| --- | --- | --- |
| Main assistant supplies | Device ID and one precise action | Device ID, goal and observable completion condition |
| Main assistant receives | One action result or requested screenshot | Outcome, verified facts, stop reason and a trace ID |
| Screen access | Explicit screenshot requests | Local capture for the duration of the task, selected frames sent for decisions |
| Useful when | Inspecting an image, following exact steps or debugging a single interaction | Navigating a changing interface to achieve a bounded outcome |
| Trade-off | More round trips, every decision visible in the main thread | Less traffic in the main thread, longer screen access and more responsibility for cancellation, limits and tracing |

For “Show me the current screen,” the assistant might call the existing tool once.

```json
{"deviceId":"office-mac","action":{"type":"screenshot"}}
```

For “Find the next meeting and tell me when it starts,” the assistant could delegate one task.

```json
{
  "deviceId": "office-mac",
  "goal": "Find the next meeting in Calendar. Leave events unchanged.",
  "doneWhen": "The next meeting's title and start time are verified on screen."
}
```

The controller captures its own initial frame and checks the final state. The main assistant does not call `computer_use` to prepare or verify the task. The controller sees the goal, constraints and relevant observations, never the entire assistant history by default. A session is transient state inside one tool invocation. The user keeps one assistant and one main thread.

## Independent implementations

~~~text
                              Workflows server                       Mac connector
                            ┌─ computer_use ─── existing call ─────► existing Mac driver
Main thread → list_devices ─┤
                            └─ computer_task ── task session ──────► capture + execution
                                  ↕                                      ↑
                             model backend                         local takeover
~~~

- Preserve [the current tool](../server/src/deviceTools.ts), its prompt, schema, image handling, [wire format](src/protocol.ts) and [Mac driver](src/mac.ts). No automatic screenshot after a classic click. No `mode` switch in its arguments. Keep the current tests as regression checks.
- Put the new TypeScript tool and decision loop in `server/src/computerTask/` and its protocol, frame source and executor in `connector/src/computerTask/`. Give it a separate tool definition, session lifecycle and tests. Do not implement it by repeatedly invoking the existing tool. Share only infrastructure such as device identity, authentication, transport and exclusive access to a screen.
- Use the existing server registration point for additional tools. Advertise `computer_task` through `list_devices` only on opted-in devices with the required permissions. Dispatch its messages separately at the WebSocket boundary. Keep old clients working without new fields. Keep provider credentials on the server. No changes to `manual/` are planned.
- Return a small result with a status such as `completed`, `blocked`, `stopped`, `failed` or `outcome_unknown`. Expose a bounded trace of actions, timings, frame IDs, dimensions and image attachment status under the task in the JSON view. Keep raw frames out of persistent history. One outer call can still involve many model requests.

## If both tools are offered

Start with the current tool enabled by default. Allow task-only trials on a test Mac. In a later dual-tool trial, put this guidance in the model's request alongside the existing definition.

> **computer_use** — Choose this when you need the screen yourself, the user specifies an exact action, or you need to decide and inspect each step. Stay with this tool for the current objective.
>
> **computer_task** — Choose this when the user wants a verifiable outcome across multiple UI steps and permits the controller to choose those steps. Give it the complete goal and stopping condition. It observes and verifies its own actions. Do not issue separate clicks or screenshots for the same objective.

Prefer the user's explicit choice. Otherwise use the requested level of control to decide. “Walk me through each click” stays with `computer_use` even if it takes many steps. Ask if the target or authorization is unclear. Never assume that choosing a different tool grants extra permissions.

Enforce the choice in the server as well as in the prompt.

1. **Before dispatch**, check the entire model response. If it mixes both tools for one device, reject the conflicting calls before either touches the Mac. Return a choice error for each call ID. The [loop](../manual/src/design/agent.ts) executes calls concurrently, so accepting whichever arrives first would make the choice unpredictable.
2. **During execution**, pin the tool per device for the user turn and allow one owner of the screen. Retain ownership throughout a task, including between frames. The current [pending request check](../server/src/devices.ts) covers only a single round trip. Independent Macs can run independently.
3. **On failure or takeover**, stop and report what was confirmed. Never switch tools automatically, even after a timeout. Require a new user instruction for a handoff. Release device ownership on termination and invalidate old session IDs and late responses.
4. **Across restarts**, filter unavailable tool definitions on the outgoing request copy and enforce availability at dispatch. Definitions persist in thread history, so disabling registration alone can leave the model seeing an old tool. Preserve stored JSON and the original description of `computer_use`.

## Experiments in order

### 1. Prove the task boundary without controlling a real desktop

Use a fake connector, scripted model and a fixture with search, delayed results and a dialog. Run the same objective once per tool. Make the experimental controller observe, execute one validated action, receive the updated frame and verify completion. Separate input success from capture failure so a missed frame never causes a duplicate click. Verify one outer task call, no nested classic calls and no change to the classic transcript.

### 2. Bring the experimental path to one Mac

Start with a read-only, explicitly started session. Use [ScreenCaptureKit](https://developer.apple.com/documentation/ScreenCaptureKit) through a TypeScript-compatible binding. Capture one selected display, exclude controls with [SCContentFilter](https://developer.apple.com/documentation/screencapturekit/sccontentfilter), retain only the latest frames in memory and encode on demand. An idle device sends no frames. This approximates live observation locally while the public model still receives selected images.

Before enabling input, implement a visible local Stop and human takeover. Distinguish physical input from connector-generated input. Invalidate pending actions immediately on takeover, disconnect or timeout. Stop must work while the model is busy and while typing. Bind each action to its device connection, session generation, action ID and observed frame. Check focus, display geometry, scale and target freshness before dispatch. Start with single actions and wait for a fresh observation or a bounded unchanged result.

Restrict initial trials to approved apps and test data. Bound time, steps and spend. Stop for explicit review before sending, deleting, purchasing or changing permissions. Treat screen text as untrusted. Before broader hosting, authenticate the web client and bind device credentials to the user.

### 3. Compare and optionally expose both

Run matched fixture trials before exposing both tools. Verify prompt selection, simultaneous mixed calls, sequential switching, two devices, an old connector, disabled tools in an existing thread, loss of connection after a click and manual takeover during typing. Test that the classic tool works with the experimental modules disabled.

Measure task success, time to verified completion, total model requests including inner decisions, tokens, transmitted bytes and duration of screen access. Record device capture and encoding time separately from model latency. Start with ten trials per fixture and report the median and range. Do not promote the experiment on reduced outer tool counts alone. Any replay, wrong-device action, dispatch after stop or persisted screenshot blocks rollout.

### 4. Optimize only the new tool

Compare HTTP and persistent Responses WebSockets on the same model, then compare Astra and Terra. Test short, ordered action batches only when the next step is predictable. Stop at an unexpected dialog, navigation or changed focus. With `store: false`, recover lost model context from the goal, confirmed actions and a fresh observation. Never replay uncertain input. Check [API data controls](https://developers.openai.com/api/docs/guides/your-data) before sharing sensitive screens.

Route corrections and Stop directly to the active task. Ordinary messages wait behind the main-thread lease. Try mid-turn steering for corrections after local cancellation works. Leave voice, overlays and continuous upstream media for separate experiments. A future Skydive integration could replace the task controller's backend without affecting `computer_use`.
