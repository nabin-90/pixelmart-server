import { MongoClient } from "mongodb";

import { env } from "./env.js";

// One reusable MongoClient per server process. Connection state is
// cached so concurrent/repeated calls share a single connection
// attempt and never open duplicate clients.
let client = null;
let db = null;
let connectPromise = null;

export async function connectDB() {
  if (db) return db;

  if (!connectPromise) {
    connectPromise = (async () => {
      client = new MongoClient(env.mongodbUri, {
        serverSelectionTimeoutMS: 10000,
      });
      await client.connect();
      db = client.db(env.mongodbDbName);
      return db;
    })();
  }

  try {
    return await connectPromise;
  } catch {
    // Reset state so a later call can retry cleanly. The thrown error
    // is intentionally generic: never surface connection strings,
    // credentials, or topology details.
    connectPromise = null;
    db = null;
    if (client) {
      await client.close(true).catch(() => {});
      client = null;
    }
    throw new Error("Failed to connect to MongoDB");
  }
}

export function getDB() {
  if (!db) {
    throw new Error("Database not connected. Call connectDB() first.");
  }
  return db;
}

export function getMongoClient() {
  if (!client) {
    throw new Error("Database not connected. Call connectDB() first.");
  }
  return client;
}

export async function pingDB() {
  const database = getDB();
  await database.command({ ping: 1 });
  return true;
}

export async function closeDB() {
  if (connectPromise) {
    await connectPromise.catch(() => {});
  }
  if (client) {
    await client.close().catch(() => {});
  }
  client = null;
  db = null;
  connectPromise = null;
}
