import z from "zod";

export namespace LlmLoopTools {
  export type JsonSchema = { [key: string]: unknown } | null;
  export type ToolDefinition = {
    name: string;
    description?: string | null;
    parameters: JsonSchema;
  };
  export type ToolImplementation<Params> = {
    paramsValidator: z.ZodObject;
    execute: (params: Params) => Promise<unknown>;
  };
  export type ToolPair<Params> = [ToolDefinition, ToolImplementation<Params>];
}
