// Shared helpers for the e2e API suite. Talks to the running server over HTTP;
// the database is only READ (counts and comparisons). Every write goes through
// the same endpoints the app and the billing software use, and only for the
// test company (E2E_COMP). Never logs passwords, tokens or customer data.
//
//   E2E_BASE_URL  default http://127.0.0.1:8080
//   E2E_COMP      default TEST01
//   E2E_USER      default TESTAPI
//   E2E_PASSWORD  required
//   E2E_DEVICE    default e2e-api-device
//   MONGO_URI     default mongodb://127.0.0.1:27018/ezbiz (read only)
//   E2E_OUT       optional run folder; results go to <E2E_OUT>/api-results.json
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";

export const CFG = {
  base: (process.env.E2E_BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, ""),
  comp: process.env.E2E_COMP || "TEST01",
  user: process.env.E2E_USER || "TESTAPI",
  password: process.env.E2E_PASSWORD || "",
  device: process.env.E2E_DEVICE || "e2e-api-device",
  mongo: process.env.MONGO_URI || "mongodb://127.0.0.1:27018/ezbiz",
  out: process.env.E2E_OUT || "",
};

if (!CFG.password) throw new Error("E2E_PASSWORD is not set (the test user's password)");
if (!/^TEST/i.test(CFG.comp)) throw new Error(`E2E_COMP must be a test company (TEST…), got ${CFG.comp}`);

/** fetch wrapper: JSON in, { status, headers, body, buffer, ms } out. */
export async function http(method, url, { token, device, body, query, raw = false } = {}) {
  const u = new URL(CFG.base + url);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (device) headers["x-mac-address"] = device;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const t0 = performance.now();
  const res = await fetch(u, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const buffer = Buffer.from(await res.arrayBuffer());
  const ms = performance.now() - t0;
  let parsed = null;
  if (!raw && /json/.test(res.headers.get("content-type") || "")) parsed = JSON.parse(buffer.toString("utf8"));
  return { status: res.status, headers: res.headers, body: parsed, buffer, ms };
}

const appSessions = new Map();
const billingSessions = new Map();

/** The rep's session (app login with the whitelisted device). */
export async function app(comp = CFG.comp) {
  if (!appSessions.has(comp)) {
    // comp_code picks the company when the same user name exists in another test company.
    const r = await http("POST", "/login", { body: { user_name: CFG.user, user_password: CFG.password, mac_address: CFG.device, comp_code: comp } });
    if (r.status !== 200) throw new Error(`app login failed: ${r.status} ${r.body?.message || ""}`);
    if (r.body.user.comp_code !== comp) throw new Error(`app login landed in the wrong company`);
    const token = r.body.token;
    const call = (method, url, opts = {}) => http(method, url, { ...opts, token, device: CFG.device });
    appSessions.set(comp, { login: r.body, call, get: (u, q) => call("GET", u, { query: q }), post: (u, b) => call("POST", u, { body: b }), put: (u, b) => call("PUT", u, { body: b }) });
  }
  return appSessions.get(comp);
}

/** The billing software's session (POST /billing-admin-sec with comp_code). */
export async function billing(comp = CFG.comp) {
  if (!billingSessions.has(comp)) {
    const r = await http("POST", "/billing-admin-sec", { body: { user_name: CFG.user, user_password: CFG.password, comp_code: comp } });
    if (r.status !== 200) throw new Error(`billing login failed: ${r.status} ${r.body?.message || ""}`);
    if (r.body.user.comp_code !== comp) throw new Error(`billing login landed in the wrong company`);
    const token = r.body.token;
    const call = (method, url, opts = {}) => http(method, url, { ...opts, token });
    billingSessions.set(comp, { login: r.body, call, get: (u, q) => call("GET", u, { query: q }), post: (u, b) => call("POST", u, { body: b }) });
  }
  return billingSessions.get(comp);
}

/** Runs scripts/create-test-company.js (test-company setup, like the orchestrator). */
export function testCompanyScript(args) {
  const r = spawnSync(process.execPath, ["scripts/create-test-company.js", ...args], {
    cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    env: { ...process.env, MONGO_URI: CFG.mongo, E2E_SCRIPT_PW: CFG.password },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`create-test-company ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

/** Read-only database handle (counts / comparisons). */
let conn = null;
export async function db() {
  if (!conn) conn = await mongoose.createConnection(CFG.mongo, { autoIndex: false, serverSelectionTimeoutMS: 10000 }).asPromise();
  return conn.db;
}
export async function closeDb() {
  if (conn) await conn.close();
  conn = null;
}

/** Merge a section into <E2E_OUT>/api-results.json (files run one after another). */
export function record(section, data) {
  if (!CFG.out) return;
  fs.mkdirSync(CFG.out, { recursive: true });
  const file = path.join(CFG.out, "api-results.json");
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  all[section] = { ...(all[section] || {}), ...data };
  fs.writeFileSync(file, JSON.stringify(all, null, 2));
}

export const sortedKeys = (o) => Object.keys(o).sort();
export const missingKeys = (o, keys) => keys.filter((k) => !Object.prototype.hasOwnProperty.call(o, k));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
export const uid = (p) => `${p}-${Date.now().toString(36)}-${process.pid}-${++seq}`;
