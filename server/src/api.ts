import { OpenaiAdapter } from "../../core/src/providers/OpenaiAdapter.ts";
import { Assistant } from "./assistant.ts";
import { connect } from "./database.ts";
import { createApi } from "./http.ts";
import { Devices } from "./devices.ts";

const provider = new OpenaiAdapter();
const { client, store, userId } = await connect();
const token = process.env.CONNECTOR_TOKEN?.trim();
const assistant = new Assistant(
  store,
  provider,
  userId,
  token ? new Devices(token) : undefined,
);
const api = createApi(assistant);
await assistant.recover();
const recovery = setInterval(() => {
  assistant.recover().catch(() => console.error("Queue recovery unavailable"));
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
