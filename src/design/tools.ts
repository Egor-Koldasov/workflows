export namespace LlmLoopTools {
  export type JsonSchema = { [key: string]: unknown } | null;
  export type ToolDefinition = {
    name: string;
    description?: string | null;
    parameters: JsonSchema;
  };
  export type ToolImplementation<Params> = {
    execute: (params: Params) => {};
  };
  export type ToolPair<Params> = [ToolDefinition, ToolImplementation<Params>];
}
