// config/redis.js
// Connections are created lazily, so importing the API (or tests) never
// opens a Redis socket until a queue operation actually needs one.
import IORedis from "ioredis";
import dotenv from "dotenv";

dotenv.config();

const url = () => process.env.REDIS_URL || "redis://127.0.0.1:6379";

function attachLogs(conn, name) {
  conn.on("connect", () => console.log(`Redis connected (${name})`));
  conn.on("error", (err) => console.error(`Redis connection error (${name}):`, err.message));
  return conn;
}

let workerConn = null;
let producerConn = null;

// Worker side: BullMQ Workers require maxRetriesPerRequest: null.
export function getWorkerConnection() {
  if (!workerConn) {
    workerConn = attachLogs(new IORedis(url(), { maxRetriesPerRequest: null }), "worker");
  }
  return workerConn;
}

// API (producer) side: fail fast instead of queueing commands forever while
// Redis is down, so /sync-itemmast answers 503 instead of hanging.
export function getProducerConnection() {
  if (!producerConn) {
    producerConn = attachLogs(
      new IORedis(url(), {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        connectTimeout: 3000,
      }),
      "api"
    );
  }
  return producerConn;
}

export default getWorkerConnection;
