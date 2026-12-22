import { z } from "zod";

// Only the transport envelope is ours. Cua owns the argument schemas.
const toolName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/);
export const catalog = z.strictObject({
  instructions: z.string().optional(),
  tools: z
    .array(
      z.strictObject({
        name: toolName,
        description: z.string().optional(),
        inputSchema: z.looseObject({ type: z.literal("object") }),
      }),
    )
    .refine(
      (tools) => new Set(tools.map((t) => t.name)).size === tools.length,
      "Duplicate MCP tool",
    ),
});
export type Catalog = z.infer<typeof catalog>;
export const device = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/),
  driver: z.literal("cua"),
  name: z.string().trim().min(1).max(100),
  platform: z.string().min(1).max(32),
  catalog,
});
export type Device = z.infer<typeof device>;
export type DeviceInfo = Omit<Device, "catalog"> & { tools: string[] };

const invocation = z.strictObject({
  name: toolName,
  arguments: z.record(z.string(), z.unknown()),
});
export type Invocation = z.infer<typeof invocation>;
export const call = z.strictObject({
  id: z.uuid(),
  invocation,
  trace: z
    .object({
      traceId: z.string().regex(/^[0-9a-f]{32}$/),
      spanId: z.string().regex(/^[0-9a-f]{16}$/),
      traceFlags: z.number(),
    })
    .optional(),
});
const outcome = z.union([
  z.strictObject({ error: z.string() }),
  z.object({
    content: z.array(z.looseObject({ type: z.string() })),
    structuredContent: z.record(z.string(), z.unknown()).optional(),
    isError: z.boolean().optional(),
  }),
]);
export type Outcome = z.infer<typeof outcome>;
export const result = z.strictObject({ id: z.uuid(), outcome });
