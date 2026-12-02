// Decode saved print jobs: writes <file>.png and <file>.json next to each .bin.
//   node e2e/printer/decode.js <job.bin...> [--width 384|576] [--db] [--comp TEST01]
// --width is only a hint for text-only jobs without a separator line.
// --db compares text-mode bills with billtrxmast (read-only, MONGO_URI or the
// local mongodb://127.0.0.1:27018/ezbiz).
import { readFileSync } from "fs";
import mongoose from "mongoose";
import { processJob, writeJob } from "./job.js";

const args = process.argv.slice(2);
const files = [];
let hintDots;
let useDb = false;
let comp = "TEST01";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--width") hintDots = Number(args[++i]);
  else if (args[i] === "--db") useDb = true;
  else if (args[i] === "--comp") comp = args[++i];
  else files.push(args[i]);
}
if (!files.length) {
  console.error("Usage: node e2e/printer/decode.js <job.bin...> [--width 384|576] [--db] [--comp TEST01]");
  process.exit(2);
}

let db;
if (useDb) {
  await mongoose.connect(process.env.MONGO_URI || "mongodb://127.0.0.1:27018/ezbiz", { serverSelectionTimeoutMS: 5000 });
  db = mongoose.connection.db;
}
let failed = 0;
try {
  for (const f of files) {
    const job = await processJob(new Uint8Array(readFileSync(f)), { hintDots, db, comp });
    const line = writeJob(f.replace(/\.bin$/i, ""), job);
    if (job.verdict !== "PASS") failed++;
    console.log(`${f}: ${line}`);
  }
} finally {
  if (db) await mongoose.disconnect();
}
process.exitCode = failed ? 1 : 0;
