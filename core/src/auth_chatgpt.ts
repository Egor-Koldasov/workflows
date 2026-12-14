import { createHash, randomBytes } from "node:crypto";
import { loadEnvFile } from "node:process";

loadEnvFile();

const registrationClientId = "dynamic_agent_client";
const randomToken = () => randomBytes(32).toString("base64url");
const redirectUri = "http://127.0.0.1:1455/auth/callback";
const hostUuid = process.env.HOST_UUID?.trim();
const clientId = process.env.CLIENT_ID || registrationClientId;

export function createAuthorizationRequest() {
  const state = randomToken();
  const nonce = randomToken();
  const codeVerifier = randomToken();

  const url = new URL("https://auth.openai.com/api/accounts/authorize");
  url.search = new URLSearchParams({
    client_id: clientId,
    ...(clientId === registrationClientId
      ? { agent_name_hint: "Workflows" }
      : {}),
    ext_agent_host_id: `urn:uuid:${hostUuid}`,
    response_type: "code",
    redirect_uri: redirectUri,
    scope:
      "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    resource: "https://api.openai.com/v1",
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256")
      .update(codeVerifier)
      .digest("base64url"),
  }).toString();

  return { url, state, nonce, codeVerifier, redirectUri };
}

const generateClientId = () => {
  if (!hostUuid) throw new Error("HOST_UUID is required for ChatGPT sign-in");

  const authResult = createAuthorizationRequest();
  console.log(authResult);
};

const exchangeAuthCode = async () => {
  const response = await fetch(
    "https://auth.openai.com/api/accounts/oauth/token",
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code: process.env.AUTH_CODE ?? "",
        code_verifier: process.env.AUTH_CODE_VERIFIER ?? "",
        redirect_uri: redirectUri,
        resource: "https://api.openai.com/v1",
      }),
    },
  );
  console.log(await response.text());
};

const refreshAccessToken = async () => {
  const refreshToken = process.env.REFRESH_TOKEN?.trim();
  if (clientId === registrationClientId || !clientId.trim()) {
    throw new Error("An issued CLIENT_ID is required to refresh access");
  }
  if (!refreshToken) throw new Error("REFRESH_TOKEN is required");

  const response = await fetch(
    "https://auth.openai.com/api/accounts/oauth/token",
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
        resource: "https://api.openai.com/v1",
      }),
    },
  );
  console.log(await response.text());
  if (!response.ok) process.exitCode = 1;
};

// generateClientId();
// await exchangeAuthCode();
await refreshAccessToken();
