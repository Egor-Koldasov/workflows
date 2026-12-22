import { createOpenAI } from "@ai-sdk/openai";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export const defaultModel = "gpt-6.3-astra";
const endpoint = "https://api.openai.com/v1";

function sharedToken() {
  if (process.env.ACCESS_TOKEN !== undefined) return process.env.ACCESS_TOKEN;
  // Read the same root file as the main API without importing its database,
  // connector or other environment settings into this process.
  try {
    return parseEnv(
      readFileSync(new URL("../../.env", import.meta.url), "utf8"),
    ).ACCESS_TOKEN;
  } catch {
    return undefined;
  }
}

export class WorkflowsAccess {
  private rejected?: string;
  constructor(readonly read = sharedToken) {}

  reject(token: string) {
    this.rejected = token;
  }

  current() {
    const token = this.read()?.trim();
    if (!token)
      return {
        problem:
          "Workflows OpenAI access is missing. Configure ACCESS_TOKEN on the Workflows server. Messages stay queued.",
      };
    if (token === this.rejected)
      return {
        problem:
          "OpenAI refused shared Workflows access. Refresh the Workflows sign-in to resume queued messages.",
      };
    this.rejected = undefined;
    // The provider authenticates the request. Local expiry just pauses claims.
    try {
      const { exp } = JSON.parse(
        Buffer.from(token.split(".")[1], "base64url").toString(),
      );
      if (typeof exp === "number" && exp * 1000 <= Date.now() + 5000)
        return {
          problem:
            "Workflows OpenAI access expired. Refresh the Workflows sign-in to resume queued messages.",
        };
    } catch {
      /* Opaque access tokens have no readable expiry. */
    }
    return { token };
  }
}

export function responses(token: string, model: string) {
  if (!token.trim()) throw Error("Missing shared Workflows access.");
  return createOpenAI({
    baseURL: endpoint,
    apiKey: token,
    fetch: (url, options) => {
      if (String(url) !== endpoint + "/responses")
        throw Error("Unexpected model endpoint");
      return fetch(url, { ...options, redirect: "error" });
    },
  }).responses(model);
}
