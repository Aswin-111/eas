// In-memory MongoDB for tests. Never touches the dev or prod database.
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { beforeAll, afterAll, afterEach } from "vitest";

let mongod;

export async function startDb() {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri(), { dbName: "ezbiz_test" });
  // Build declared indexes (unique constraints matter for the tests).
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
}

export async function clearDb() {
  const collections = await mongoose.connection.db.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
}

export async function stopDb() {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
}

/** Call at top level of a test file. */
export function useTestDb({ clearAfterEach = true } = {}) {
  beforeAll(startDb);
  if (clearAfterEach) afterEach(clearDb);
  afterAll(stopDb);
}
