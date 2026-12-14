import { z } from "zod";

export const deviceId = z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/);
export const device = z.strictObject({
  id: deviceId,
  name: z.string().trim().min(1).max(100),
  platform: z.string().min(1).max(32),
  tools: z
    .array(z.string().regex(/^[a-z0-9_-]{1,64}$/))
    .min(1)
    .max(32),
});
export type Device = z.infer<typeof device>;

const point = { x: z.int().nonnegative(), y: z.int().nonnegative() };
export const action = z.union([
  z.strictObject({ type: z.literal("screenshot") }),
  z.strictObject({ type: z.literal("move"), ...point }),
  z.strictObject({
    type: z.literal("click"),
    ...point,
    button: z.enum(["left", "right", "double"]),
  }),
  z.strictObject({
    type: z.literal("scroll"),
    ...point,
    pixels: z.int().min(-3000).max(3000).describe("Positive scrolls down"),
  }),
  z.strictObject({
    type: z.literal("type"),
    text: z.string().min(1).max(2000),
  }),
  z.strictObject({
    type: z.literal("key"),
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
]);
export type Action = z.infer<typeof action>;

export const call = z.strictObject({
  id: z.uuid(),
  tool: z.literal("computer_use"),
  action,
});

export const outcome = z.union([
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ error: z.string().min(1).max(500) }),
  z.strictObject({
    width: z.int().positive().max(1600),
    height: z.int().positive().max(1600),
    jpeg: z.string().max(4_000_000).startsWith("/9j/").base64(),
  }),
]);
export type Outcome = z.infer<typeof outcome>;
export const result = z.strictObject({ id: z.uuid(), outcome });
