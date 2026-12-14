import { MongoClient } from "mongodb";
import { MongoLoopStorage } from "../../core/src/db/mongodb/mongo-storage.ts";

export async function connect() {
  const client = new MongoClient(
    process.env.MONGODB_URI || "mongodb://127.0.0.1:27017",
    {
      serverSelectionTimeoutMS: 5000,
    },
  );
  try {
    await client.connect();
    const store = new MongoLoopStorage(
      client.db(process.env.MONGODB_DB || "workflows"),
    );
    // Both local services use the same identity as the CLI by default.
    const userId = process.env.ASSISTANT_USER_ID?.trim() || "egor";
    return { client, store, userId };
  } catch {
    await client.close();
    throw new Error(
      "Cannot connect to MongoDB. Check MONGODB_URI and database availability.",
    );
  }
}
