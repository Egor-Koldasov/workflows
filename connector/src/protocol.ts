import { z } from "zod";

export const deviceId = z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/);
export const device = z.strictObject({
  id: deviceId,
  driver: z.literal("cua"),
  name: z.string().trim().min(1).max(100),
  platform: z.string().min(1).max(32),
  tools: z
    .array(z.string().regex(/^[a-z0-9_-]{1,64}$/))
    .min(1)
    .max(32),
});
export type Device = z.infer<typeof device>;

const point = { x: z.int().nonnegative(), y: z.int().nonnegative() };
const windowTarget = { pid: z.int().positive(), window_id: z.int().positive() };
const id = z.string().min(1).max(256);
const element_token = z
  .string()
  .max(64)
  .regex(/^s[0-9a-f]{8}:[0-9]+$/);
const tab = { target_id: id, tab_id: id };
const text = z.string().min(1).max(2000);
const query = z
  .string()
  .max(200)
  .describe("Empty for the default view, or filter by text");
const view = z
  .uuid()
  .describe("Single-use view from inspect_window or inspect_tab");
const button = z.enum(["left", "right", "double"]);
const wheel = {
  direction: z.enum(["up", "down", "left", "right"]),
  amount: z.int().min(1).max(50).describe("Wheel notches"),
};
export const action = z.union([
  z.strictObject({ type: z.literal("list_apps") }),
  z.strictObject({
    type: z.literal("list_windows"),
    app: z
      .string()
      .max(100)
      .describe("App name or bundle ID. Empty lists all."),
  }),
  z.strictObject({ type: z.literal("inspect_window"), ...windowTarget, query }),
  z.strictObject({ type: z.literal("click"), view, ...point, button }),
  z.strictObject({ type: z.literal("move"), view, ...point }),
  z.strictObject({ type: z.literal("scroll"), view, ...point, ...wheel }),
  z.strictObject({ type: z.literal("press_element"), view, element_token }),
  z.strictObject({ type: z.literal("set_value"), view, element_token, text }),
  z.strictObject({ type: z.literal("type"), view, text }),
  z.strictObject({
    type: z.literal("key"),
    view,
    key: z.enum([
      ..."abcdefghijklmnopqrstuvwxyz0123456789",
      "enter",
      "escape",
      "tab",
      "space",
      "backspace",
      "delete",
      "left",
      "right",
      "up",
      "down",
      "home",
      "end",
      "pageup",
      "pagedown",
    ]),
    modifiers: z
      .array(z.enum(["command", "option", "control", "shift"]))
      .max(4),
  }),
  z.strictObject({ type: z.literal("bind_browser"), ...windowTarget }),
  z.strictObject({ type: z.literal("prepare_browser"), ...windowTarget }),
  z.strictObject({ type: z.literal("inspect_tab"), ...tab, query }),
  z.strictObject({ type: z.literal("tab_click"), view, ref: id, button }),
  z.strictObject({
    type: z.literal("tab_type"),
    view,
    ref: id,
    text,
    replace: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("tab_scroll"),
    view,
    ref: id,
    pixels: z.int().min(-3000).max(3000),
  }),
  z.strictObject({
    type: z.literal("tab_navigate"),
    view,
    url: z
      .string()
      .max(2000)
      .regex(/^https?:\/\//i),
  }),
]);
export type Action = z.infer<typeof action>;

export const call = z.strictObject({
  id: z.uuid(),
  tool: z.literal("computer_use"),
  action,
});

export const outcome = z.union([
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    observation: z.string().max(16000),
    view: z.uuid().optional(),
  }),
  z.strictObject({ error: z.string().min(1).max(500) }),
  z.strictObject({
    observation: z.string().max(16000),
    view: z.uuid(),
    width: z.int().positive().max(1600),
    height: z.int().positive().max(1600),
    jpeg: z.string().max(4_000_000).startsWith("/9j/").base64(),
  }),
]);
export type Outcome = z.infer<typeof outcome>;
export const result = z.strictObject({ id: z.uuid(), outcome });
