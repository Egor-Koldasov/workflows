import { randomUUID } from "node:crypto";
import { outcome, type Action, type Outcome } from "./protocol.ts";

type Fields = Record<string, unknown>;
type Reply = {
  isError?: boolean;
  structuredContent?: Fields;
  content: Array<{
    type: string;
    text?: unknown;
    data?: unknown;
    mimeType?: unknown;
  }>;
};
export type Call = (
  name: string,
  args: Fields,
  signal: AbortSignal,
) => Promise<Reply>;
type View =
  | {
      kind: "window";
      pid: number;
      window_id: number;
      snapshot?: string;
      capture?: string;
      width: number;
      height: number;
    }
  | { kind: "tab"; target_id: string; tab_id: string };
const background = { delivery_mode: "background" };
const image = {
  include_screenshot: true,
  screenshot_format: "jpeg",
  max_image_dimension: 1280,
  screenshot_quality: 80,
};
const session = "Workflows";
const unavailable = {
  error: "View expired or wrong target. Inspect that window or tab again.",
};
const modifier = {
  command: "cmd",
  option: "option",
  control: "ctrl",
  shift: "shift",
};
const clip = (value: string) =>
  value.length <= 16000
    ? value
    : value.slice(0, 15900) + "\n[Truncated. Narrow the query.]";
function describe(r: Reply) {
  return r.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}
function failure(r: Reply) {
  const code = r.structuredContent?.code;
  return {
    error: (
      "Cua " +
      (typeof code === "string" ? code + ": " : "") +
      (describe(r) || "action refused. Inspect the target again.")
    ).slice(0, 500),
  };
}

// The display name can differ from the product name, and a native name
// search can match only helper windows. Resolve running owners first.
async function discoverWindows(
  run: (name: string, args: Fields) => Promise<Reply>,
  filter: string,
) {
  const catalog = await run("list_apps", {});
  if (catalog.isError) return failure(catalog);
  const apps = catalog.structuredContent?.apps;
  if (!Array.isArray(apps)) return { error: "Cua app metadata unavailable." };
  const running = apps.filter(
    (a) => a.running && Number.isInteger(a.pid) && typeof a.name === "string",
  );
  const app = filter.trim();
  const key = app.toLowerCase();
  const bundle = (a: { bundle_id?: string }) => a.bundle_id?.toLowerCase();
  const exact = running.filter((a) => bundle(a) === key);
  const owners = exact.length
    ? exact
    : running.filter(
        (a) =>
          a.name.toLowerCase() === key || bundle(a)?.split(".").at(-1) === key,
      );
  const matches = new Map<number, string>();
  // Use bundle IDs for renamed apps. Keep Cua's normal window/modal layer
  // filtering (a raw PID search would also return overlays).
  const queries = new Set(owners.map((a) => a.bundle_id || a.name));
  if (!queries.size) queries.add(app);
  for (const query of queries) {
    const r = await run("list_windows", query ? { app: query } : {});
    if (r.isError) return failure(r);
    const windows = r.structuredContent?.windows;
    if (!Array.isArray(windows))
      return { error: "Cua window metadata unavailable." };
    for (const w of windows) {
      if (w.kind === "window_sharing_indicator") continue;
      const owner = running.find((a) => a.pid === w.pid);
      if (owners.length && !owners.includes(owner)) continue;
      if (key && !owners.length && !w.app_name?.toLowerCase().includes(key))
        continue;
      matches.set(
        w.window_id,
        JSON.stringify({
          app_name: w.app_name,
          bundle_id: owner?.bundle_id,
          pid: w.pid,
          window_id: w.window_id,
          is_on_screen: w.is_on_screen,
          on_current_space: w.on_current_space,
          minimized: w.minimized,
          width: w.bounds?.width,
          height: w.bounds?.height,
          title: w.title,
        }),
      );
    }
  }
  return {
    observation: matches.size
      ? clip([...matches.values()].join("\n"))
      : "No verified matching windows. Ask for the exact app or window. Do not infer content from other apps.",
  };
}

// An observation authorizes one action on that exact surface. Never infer a
// target from the frontmost window, cursor, selected tab or a previous socket.
export function controls(call: Call, allowProfile = false) {
  const views = new Map<string, View>();
  return async function execute(
    action: Action,
    signal: AbortSignal,
  ): Promise<Outcome> {
    const run = (name: string, args: Fields) =>
      call(name, { ...args, session }, signal);
    const act = async (name: string, args: Fields) => {
      const r = await run(name, args);
      if (r.isError) return failure(r);
      return {
        observation: clip(
          describe(r) || "Dispatched. Inspect again to verify.",
        ),
      };
    };
    if (signal.aborted) return { error: "Disconnected." };
    switch (action.type) {
      case "list_windows":
        return discoverWindows(run, action.app);
      case "prepare_browser":
        if (!allowProfile)
          return {
            error:
              "Existing-profile attachment is off. Only the Mac owner can enable CUA_ALLOW_EXISTING_PROFILE locally.",
          };
        return act("browser_prepare", {
          pid: action.pid,
          window_id: action.window_id,
          ...background,
          strategy: { kind: "existing_profile" },
          allow_launch: false,
        });
      case "bind_browser": {
        const r = await run("get_browser_state", {
          pid: action.pid,
          window_id: action.window_id,
        });
        if (r.isError) return failure(r);
        if (r.structuredContent?.mutation_allowed === false)
          return {
            error:
              "Cua could not establish an exact browser binding. Choose another window.",
          };
        return { observation: clip(describe(r)) };
      }
      case "inspect_tab":
      case "inspect_window": {
        const native = action.type === "inspect_window";
        const options = {
          ...image,
          ...(action.query ? { query: action.query } : {}),
        };
        const r = native
          ? await run("get_window_state", {
              ...options,
              pid: action.pid,
              window_id: action.window_id,
              include_accessibility_tree: true,
              tree_format: "markdown",
              max_elements: 180,
            })
          : await run("get_browser_state", {
              ...options,
              target_id: action.target_id,
              tab_id: action.tab_id,
              snapshot_format: "semantic_v2",
              include_snapshot: true,
            });
        if (r.isError) return failure(r);
        const d = r.structuredContent ?? {};
        const ref = randomUUID();
        const observation = clip(describe(r) || JSON.stringify(d));
        const frame = r.content.find(
          (c) => c.type === "image" && c.mimeType === "image/jpeg",
        );
        const width = Number(d.screenshot_width),
          height = Number(d.screenshot_height);
        if (
          native &&
          (d.pid !== action.pid || d.window_id !== action.window_id)
        )
          return {
            error: "Cua did not confirm this window. Refresh list_windows.",
          };
        const hasPixels =
          frame &&
          d.screenshot_frame_valid !== false &&
          width > 0 &&
          height > 0;
        const parsed = outcome.safeParse({
          observation,
          view: ref,
          ...(hasPixels ? { width, height, jpeg: frame.data } : {}),
        });
        if (!parsed.success)
          return {
            error:
              "Cua observation exceeded the image limit or returned an invalid JPEG.",
          };
        // A newer snapshot invalidates older coordinate spaces on that surface.
        for (const [key, v] of views) {
          if (
            action.type === "inspect_window"
              ? v.kind === "window" &&
                action.pid === v.pid &&
                action.window_id === v.window_id
              : v.kind === "tab" &&
                action.target_id === v.target_id &&
                action.tab_id === v.tab_id
          )
            views.delete(key);
        }
        if (views.size >= 16) views.delete(views.keys().next().value!);
        views.set(
          ref,
          native
            ? {
                kind: "window",
                pid: action.pid,
                window_id: action.window_id,
                width: hasPixels ? width : 0,
                height: hasPixels ? height : 0,
                snapshot:
                  typeof d.snapshot_id === "string" ? d.snapshot_id : undefined,
                capture:
                  typeof d.capture_id === "string" ? d.capture_id : undefined,
              }
            : {
                kind: "tab",
                target_id: action.target_id,
                tab_id: action.tab_id,
              },
        );
        return parsed.data;
      }
    }
    const target = views.get(action.view);
    if (!target) return unavailable;
    views.delete(action.view);
    if (target.kind === "tab") {
      const tab = { target_id: target.target_id, tab_id: target.tab_id };
      switch (action.type) {
        case "tab_navigate": {
          let url: URL;
          try {
            url = new URL(action.url);
          } catch {
            return { error: "Invalid web URL." };
          }
          if (
            !["https:", "http:"].includes(url.protocol) ||
            url.username ||
            url.password
          )
            return { error: "Use a web URL without credentials." };
          return act("browser_navigate", { ...tab, url: url.href });
        }
        case "tab_click":
          return action.button === "left"
            ? act("browser_click", { ...tab, ...background, ref: action.ref })
            : act("browser_pointer", {
                ...tab,
                ...background,
                action: action.button + "_click",
                ref: action.ref,
              });
        case "tab_scroll":
          return act("browser_pointer", {
            ...tab,
            ...background,
            action: "scroll",
            ref: action.ref,
            delta_y: action.pixels,
            delta_x: 0,
          });
        case "tab_type":
          return act("browser_type", {
            ...tab,
            ref: action.ref,
            text: action.text,
            replace: action.replace,
          });
        default:
          return unavailable;
      }
    }
    const win = { pid: target.pid, window_id: target.window_id };
    const scoped = { ...win, ...background, scope: "window" };
    if (
      "x" in action &&
      (action.x >= target.width || action.y >= target.height)
    )
      return {
        error:
          "Outside the latest window screenshot. Inspect the window again.",
      };
    if (
      "element_token" in action &&
      (!target.snapshot ||
        !action.element_token.startsWith(target.snapshot + ":"))
    )
      return { error: "Use the current snapshot's element_token." };
    switch (action.type) {
      case "move":
        return act("move_cursor", {
          ...background,
          target: { kind: "window", ...win },
          x: action.x,
          y: action.y,
        });
      case "click":
        return act("click", {
          ...scoped,
          x: action.x,
          y: action.y,
          button: action.button === "right" ? "right" : "left",
          count: action.button === "double" ? 2 : 1,
          ...(target.capture ? { capture_id: target.capture } : {}),
        });
      case "scroll":
        return act("scroll", {
          ...scoped,
          x: action.x,
          y: action.y,
          direction: action.direction,
          amount: action.amount,
        });
      case "press_element":
        return act("click", { ...scoped, element_token: action.element_token });
      case "set_value":
        return act("set_value", {
          ...win,
          element_token: action.element_token,
          value: action.text,
        });
      case "type":
        return act("type_text", {
          ...scoped,
          text: action.text,
          literal: true,
        });
      case "key":
        return act("press_key", {
          ...scoped,
          key: action.key === "enter" ? "return" : action.key,
          modifiers: action.modifiers.map((k) => modifier[k]),
        });
      default:
        return unavailable;
    }
  };
}
