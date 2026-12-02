// Fake network receipt printer for the end-to-end run.
//
//   node e2e/printer/server.js [--port 9101] [--host 127.0.0.1] [--out <dir>]
//                              [--paper 58|80] [--db] [--comp TEST01]
//
// One TCP connection = one job (the app sends every copy of a print over one
// connection, each copy starting with ESC @). When the connection closes the
// raw bytes are saved as job-NNN.bin, then decoded, checked and rendered to
// job-NNN.png / job-NNN.json. One log line per job; no bill text is logged.
//
// --paper is only a hint for text-only jobs without a separator line (see
// inferPaper in escpos.js). --db compares printed bills with billtrxmast
// (read-only). Port 9100 is often taken on a dev PC (Dart DevTools), so the
// default is 9101: `adb reverse tcp:9100 tcp:9101` lets the phone app keep
// printing to 127.0.0.1:9100.
//
// Stops on SIGINT / SIGTERM, when a file named STOP appears in --out, or
// (with --stop-on-stdin-end) when stdin closes. Writes summary.json on exit.
import { existsSync, mkdirSync, writeFileSync } from "fs";
import net from "net";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import { processJob, writeJob } from "./job.js";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : dflt;
};
const port = Number(opt("port", process.env.E2E_PRINTER_PORT || 9101));
const host = opt("host", "127.0.0.1");
const defaultOut = fileURLToPath(new URL("../../../_e2e_data/printer-dev", import.meta.url));
const outDir = path.resolve(opt("out", process.env.E2E_OUT || defaultOut));
const paper = Number(opt("paper", 0));
const hintDots = paper === 58 ? 384 : paper === 80 ? 576 : undefined;
const comp = opt("comp", "TEST01");
mkdirSync(outDir, { recursive: true });

let db;
if (args.includes("--db")) {
  await mongoose.connect(process.env.MONGO_URI || "mongodb://127.0.0.1:27018/ezbiz", { serverSelectionTimeoutMS: 5000 });
  db = mongoose.connection.db;
}

const jobs = [];
let seq = 0;
let pending = Promise.resolve();
const ts = () => new Date().toISOString().slice(11, 19);

const server = net.createServer((sock) => {
  const no = ++seq;
  const parts = [];
  const started = Date.now();
  let writes = 0;
  sock.on("data", (d) => {
    parts.push(d);
    writes++;
  });
  sock.on("error", (e) => console.log(`${ts()} job ${no}: socket error ${e.code || e.message}`));
  sock.on("close", () => {
    const bytes = new Uint8Array(Buffer.concat(parts));
    const name = `job-${String(no).padStart(3, "0")}`;
    const base = path.join(outDir, name);
    writeFileSync(`${base}.bin`, bytes);
    // Decode in order, one at a time.
    pending = pending.then(async () => {
      try {
        if (!bytes.length) {
          console.log(`${ts()} ${name}: empty connection (status probe?)`);
          jobs.push({ job: name, verdict: "EMPTY", bytes: 0 });
          return;
        }
        const job = await processJob(bytes, { hintDots, db, comp });
        const line = writeJob(base, job);
        jobs.push({ job: name, verdict: job.verdict, kind: job.kind, heading: job.results[0]?.bill?.heading ?? null, billNo: job.results[0]?.bill?.billNo ?? null, mm: job.paper.mm, copies: job.copies, bytes: job.bytes, reads: writes, ms: Date.now() - started });
        console.log(`${ts()} ${name}: ${line}`);
      } catch (e) {
        jobs.push({ job: name, verdict: "ERROR", error: e.message });
        console.log(`${ts()} ${name}: decoder error ${e.message}`);
      }
    });
  });
});

server.listen(port, host, () => console.log(`Fake printer listening on ${host}:${server.address().port}, jobs → ${outDir}`));
server.on("error", (e) => {
  console.error(`Fake printer: cannot listen on ${host}:${port}: ${e.code || e.message}`);
  process.exit(1);
});

let stopping = false;
async function stop(reason) {
  if (stopping) return;
  stopping = true;
  server.close();
  await pending;
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ stopped: reason, jobs }, null, 2) + "\n");
  const bad = jobs.filter((j) => j.verdict !== "PASS" && j.verdict !== "EMPTY").length;
  console.log(`Fake printer stopped (${reason}): ${jobs.length} job(s), ${bad} not passing`);
  if (db) await mongoose.disconnect().catch(() => {});
  process.exit(0);
}
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
if (args.includes("--stop-on-stdin-end")) {
  process.stdin.on("end", () => stop("stdin closed"));
  process.stdin.on("error", () => {});
  process.stdin.resume();
}
const stopFile = path.join(outDir, "STOP");
setInterval(() => {
  if (existsSync(stopFile)) stop("STOP file");
}, 500).unref();
