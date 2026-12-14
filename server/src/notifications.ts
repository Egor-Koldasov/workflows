import { connect } from "./database.ts";
import { createEvents } from "./events.ts";

const { client, store, userId } = await connect();
const events = createEvents(store, userId);
events.server.listen(3001, "127.0.0.1", () =>
  console.log("Thread events on port 3001"),
);

function close() {
  events.close();
  void client.close();
}
process.once("SIGINT", close);
process.once("SIGTERM", close);
