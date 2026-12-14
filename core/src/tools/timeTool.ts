import { zodResponsesFunction } from "openai/helpers/zod.mjs";
import { LlmLoopTools } from "../design/tools.ts";
import z from "zod";

const timeToolParams = z.object({});
export const timeTool: LlmLoopTools.ToolPair<z.input<typeof timeToolParams>> = [
  zodResponsesFunction({
    name: "get-time",
    description: "Returns a current system time.",
    parameters: timeToolParams,
  }),
  {
    paramsValidator: timeToolParams,
    async execute(params) {
      return new Date().toString();
    },
  },
];
