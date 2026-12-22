import { turnFetch } from "./turn.ts";
import { OpenaiAdapter } from "../../core/src/providers/OpenaiAdapter.ts";
import { Assistant } from "./assistant.ts";
import { connect } from "./database.ts";
import { createApi } from "./http.ts";
import { Devices } from "./devices.ts";

// Expiry is a local scheduling hint only. The provider verifies authorization.
function accessReady() {
  const token = process.env.ACCESS_TOKEN?.trim();
  if (!token) return false;
  try {
    const { exp } = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString(),
    );
    return typeof exp !== "number" || exp * 1000 > Date.now() + 5000;
  } catch {
    return true;
  } // Opaque API keys have no local expiry.
}

const provider = new OpenaiAdapter();
const { client, store, userId } = await connect();
const token = process.env.CONNECTOR_TOKEN?.trim();
const assistant = new Assistant(
  store,
  provider,
  userId,
  token
    ? new Devices(token, undefined, process.env.CUA_DEVICE_ID?.trim())
    : undefined,
  accessReady,
);
provider.client = provider.client.withOptions({ fetch: turnFetch });
const api = createApi(assistant);
await assistant.recoverAll();
const recovery = setInterval(() => {
  assistant
    .recoverAll()
    .catch(() => console.error("Queue recovery unavailable"));
}, 15000);

async function close() {
  clearInterval(recovery);
  await api.close();
  await client.close();
}
process.once("SIGINT", close);
process.once("SIGTERM", close);

const address = await api.listen({ host: "127.0.0.1", port: 3000 });
console.log("Assistant API", address);
