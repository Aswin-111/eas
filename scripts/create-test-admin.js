// Create (or remove) a LOCAL-ONLY admin for the whitelist_admin end-to-end
// test. Refuses any database that is not on this machine, so it can never
// create an admin on the server.
//
//   node scripts/create-test-admin.js --user E2EADMIN --password-env E2E_PW_ADMIN
//   node scripts/create-test-admin.js --remove --user E2EADMIN
//
// The name must start with E2E. The password is stored as a bcrypt hash and
// is never printed. Only admins this script created can be changed/removed.
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { pathToFileURL } from "url";
import Admin from "../models/Admin.js";
import Counter from "../models/Counter.js";
import { parseArgs } from "./create-test-company.js";

dotenv.config();

const markerId = (user) => `testadmin:${user}`;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** True only for a mongodb:// URI whose every host is this machine. */
export function isLocalMongoUri(uri) {
  const m = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)/.exec(String(uri || "").trim());
  if (!m) return false; // mongodb+srv:// (Atlas) and anything else: not local
  const hostOf = (h) => (h.startsWith("[") ? h.slice(1, h.indexOf("]")) : h.replace(/:\d+$/, ""));
  return m[1].split(",").every((h) => LOCAL_HOSTS.has(hostOf(h)));
}

function checkUser(user) {
  if (!/^E2E[A-Za-z0-9_-]{1,30}$/.test(String(user || ""))) throw new Error("--user must start with E2E (letters, digits, - or _)");
}

/** Needs an open mongoose connection to a local database. */
export async function createTestAdmin(opts) {
  const user = String(opts.user || "").trim();
  checkUser(user);
  const password = opts["password-env"] ? process.env[opts["password-env"]] : opts.password;
  if (!password) throw new Error("--password-env <VAR> (or --password) is required");
  const existing = await Admin.findOne({ username: user }).lean();
  if (existing && !(await Counter.exists({ _id: markerId(user) }))) {
    throw new Error(`Admin ${user} exists and was not created by this script; refusing to change it.`);
  }
  await Counter.updateOne({ _id: markerId(user) }, { $set: { seq: 1 } }, { upsert: true });
  await Admin.updateOne({ username: user }, { $set: { password: await bcrypt.hash(String(password), 10) } }, { upsert: true });
  return { user, created: !existing };
}

export async function removeTestAdmin(opts) {
  const user = String(opts.user || "").trim();
  checkUser(user);
  if (!(await Counter.exists({ _id: markerId(user) }))) {
    if (await Admin.exists({ username: user })) throw new Error(`Admin ${user} was not created by this script; refusing to remove it.`);
    return { user, removed: 0 };
  }
  const removed = (await Admin.deleteOne({ username: user })).deletedCount;
  await Counter.deleteOne({ _id: markerId(user) });
  return { user, removed };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const uri = process.env.MONGO_URI || "mongodb://127.0.0.1:27018/ezbiz";
    if (!isLocalMongoUri(uri)) throw new Error("MONGO_URI is not a local database (127.0.0.1 / localhost). Test admins are local only.");
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
    console.log(`Database: ${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`);
    const r = opts.remove ? await removeTestAdmin(opts) : await createTestAdmin(opts);
    console.log(opts.remove ? `Removed test admin ${r.user}: ${r.removed}` : `Test admin ${r.user} ${r.created ? "created" : "updated"}`);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}
