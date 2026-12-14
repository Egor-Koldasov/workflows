import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import koffi from "koffi";
import type { Action, Outcome } from "./protocol.ts";

const run = promisify(execFile);
const cg = koffi.load(
  "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
);
const cf = koffi.load(
  "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
);
const release = cf.func("void CFRelease(void *)");
const mainDisplay = cg.func("uint32_t CGMainDisplayID()");
const point = koffi.struct({ x: "double", y: "double" });
const rect = koffi.struct({
  x: "double",
  y: "double",
  width: "double",
  height: "double",
});
const bounds = cg.func("CGDisplayBounds", rect, ["uint32_t"]);
const canCapture = cg.func("bool CGPreflightScreenCaptureAccess()");
const canPost = cg.func("bool CGPreflightPostEventAccess()");
const mouse = cg.func("CGEventCreateMouseEvent", "void *", [
  "void *",
  "uint32_t",
  point,
  "uint32_t",
]);
const scroll = cg.func(
  "void *CGEventCreateScrollWheelEvent2(void *, uint32_t, uint32_t, int32_t, int32_t, int32_t)",
);
const keyboard = cg.func(
  "void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)",
);
const unicode = cg.func(
  "void CGEventKeyboardSetUnicodeString(void *, size_t, const uint16_t *)",
);
const setFlags = cg.func("void CGEventSetFlags(void *, uint64_t)");
const setField = cg.func(
  "void CGEventSetIntegerValueField(void *, uint32_t, int64_t)",
);
const post = cg.func("void CGEventPost(uint32_t, void *)");

// macOS virtual key codes (US layout) and CGEventFlags.
const keys: Record<string, number> = {
  a: 0,
  s: 1,
  d: 2,
  f: 3,
  h: 4,
  g: 5,
  z: 6,
  x: 7,
  c: 8,
  v: 9,
  b: 11,
  q: 12,
  w: 13,
  e: 14,
  r: 15,
  y: 16,
  t: 17,
  1: 18,
  2: 19,
  3: 20,
  4: 21,
  6: 22,
  5: 23,
  9: 25,
  7: 26,
  8: 28,
  0: 29,
  o: 31,
  u: 32,
  i: 34,
  p: 35,
  enter: 36,
  l: 37,
  j: 38,
  k: 40,
  n: 45,
  m: 46,
  tab: 48,
  space: 49,
  backspace: 51,
  escape: 53,
  home: 115,
  pageup: 116,
  delete: 117,
  end: 119,
  pagedown: 121,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
};
const flags = {
  shift: 1 << 17,
  control: 1 << 18,
  option: 1 << 19,
  command: 1 << 20,
};

function emit(event: unknown, configure?: (event: unknown) => void) {
  if (!event) throw new Error("Cannot create input event");
  try {
    configure?.(event);
    post(0, event);
  } finally {
    release(event);
  }
}

async function screenshot(width: number, height: number): Promise<Outcome> {
  if (!canCapture())
    return {
      error:
        "Allow Screen Recording for the connector's terminal in macOS Privacy & Security.",
    };
  const dir = await mkdtemp(join(tmpdir(), "workflows-"));
  try {
    const file = join(dir, "screen.jpg");
    await run("/usr/sbin/screencapture", ["-x", "-m", "-t", "jpg", file], {
      timeout: 6000,
    });
    await run("/usr/bin/sips", ["-z", String(height), String(width), file], {
      timeout: 6000,
    });
    const jpeg = await readFile(file, "base64");
    if (jpeg.length > 4_000_000)
      return { error: "Screenshot exceeds size limit" };
    return { width, height, jpeg };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function computerUse(
  action: Action,
  signal: AbortSignal,
): Promise<Outcome> {
  // Pointer events use logical points, even on Retina displays.
  const screen = bounds(mainDisplay());
  const scale = Math.min(1, 1600 / Math.max(screen.width, screen.height));
  const width = Math.round(screen.width * scale);
  const height = Math.round(screen.height * scale);
  if (action.type === "screenshot") return screenshot(width, height);
  if (!canPost())
    return {
      error:
        "Allow Accessibility for the connector's terminal in macOS Privacy & Security.",
    };

  if ("x" in action) {
    if (action.x >= width || action.y >= height)
      return { error: "Outside the main display. Take another screenshot." };
    const location = {
      x: (action.x * screen.width) / width,
      y: (action.y * screen.height) / height,
    };
    emit(mouse(null, 5, location, 0)); // mouse moved
    if (action.type === "scroll") {
      await delay(50, undefined, { signal });
      emit(scroll(null, 0, 1, -action.pixels, 0, 0));
    } else if (action.type === "click") {
      const right = action.button === "right";
      const count = action.button === "double" ? 2 : 1;
      for (let i = 1; i <= count; i++) {
        // Mouse down/up, with kCGMouseEventClickState set for double-clicks.
        for (const kind of right ? [3, 4] : [1, 2])
          emit(mouse(null, kind, location, Number(right)), (e) =>
            setField(e, 1, i),
          );
      }
    }
  } else if (action.type === "key") {
    const modifiers = action.modifiers.reduce(
      (bits, key) => bits | flags[key],
      0,
    );
    for (const down of [true, false])
      emit(keyboard(null, keys[action.key], down), (e) =>
        setFlags(e, modifiers),
      );
  } else {
    // Keep surrogate pairs intact and stay below the per-event Unicode limit.
    for (const chunk of action.text.match(/[\s\S]{1,10}/gu) ?? []) {
      for (const down of [true, false])
        emit(keyboard(null, 0, down), (e) =>
          unicode(e, chunk.length, Buffer.from(chunk, "utf16le")),
        );
      await delay(8, undefined, { signal });
    }
  }
  return { ok: true };
}
