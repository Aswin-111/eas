// Create (or remove) a throw-away test company for end-to-end testing.
//
//   node scripts/create-test-company.js --from 110111 --to TEST01 --items 300 --customers 30 \
//     --user TESTBILL --password <pw> --device <device id> --gst N --modules O,B \
//     --prefix TEST- --format 000 [--gstin 27AAPFU0939F1ZV] [--force]
//
//   --items all / --customers all   copy every item / customer of --from
//   --password-env NAME             read the password from that environment
//                                   variable instead of the command line
//   --gst none                      save the settings without a GST type
//   --skip-masters                  keep TEST01's items and customers as they
//                                   are (add a user or device, change settings)
//
//   node scripts/create-test-company.js --remove --to TEST01 [--force]
//
// Only ever writes documents whose comp_code is the --to company. Works
// against any MONGO_URI (local or the server); the URI is never printed, and
// neither is the password (it is stored as a bcrypt hash).
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { pathToFileURL } from "url";
import BillTrxFile from "../models/BillTrxFile.js";
import BillTrxMast from "../models/BillTrxMast.js";
import CompMast from "../models/CompMast.js";
import Counter from "../models/Counter.js";
import CustMast from "../models/CustMast.js";
import ItemMast from "../models/ItemMast.js";
import OrdMast from "../models/OrdMast.js";
import OrdTrxfile from "../models/OrdTrxfile.js";
import UserMast from "../models/UserMast.js";
import WhitelistedDevice from "../models/WhitelistedDevice.js";
import { saveCompanySettings } from "../services/companyService.js";

dotenv.config();

const BOOLEAN_FLAGS = new Set(["remove", "force", "skip-masters"]);
const CODE = /^[A-Za-z0-9_-]{1,20}$/;
const markerId = (comp) => `testco:${comp}`;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every collection that holds per-company data, as [label, model]. */
const PER_COMPANY = [
  ["items", ItemMast],
  ["customers", CustMast],
  ["users", UserMast],
  ["devices", WhitelistedDevice],
  ["orders", OrdMast],
  ["order lines", OrdTrxfile],
  ["bills", BillTrxMast],
  ["bill lines", BillTrxFile],
  ["company", CompMast],
];

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`Unexpected argument: ${a}`);
    const eq = a.indexOf("=");
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      out[key] = true;
    } else if (eq > 0) {
      out[key] = a.slice(eq + 1);
    } else {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`Missing value for --${key}`);
      out[key] = v;
      i++;
    }
  }
  return out;
}

async function counts(comp) {
  const out = {};
  for (const [label, Model] of PER_COMPANY) out[label] = await Model.countDocuments({ comp_code: comp });
  return out;
}

/** True when --to holds data this script did not create. */
async function hasRealData(comp) {
  if (await Counter.exists({ _id: markerId(comp) })) return false;
  const c = await counts(comp);
  return Object.values(c).some((n) => n > 0);
}

function checkTo(to) {
  if (!to || !CODE.test(to)) throw new Error("--to must be a company code (letters, digits, - or _, up to 20)");
}

const strip = ({ _id, __v, createdAt, updatedAt, ...rest }) => rest;

/** Creates or refreshes the test company. Needs an open mongoose connection. */
export async function createTestCompany(opts, now = new Date()) {
  const to = String(opts.to || "").trim();
  const from = String(opts.from || "").trim();
  checkTo(to);
  if (!from) throw new Error("--from <comp_code> is required (the company to copy items and customers from)");
  if (from === to) throw new Error("--from and --to must be different companies");
  const password = opts["password-env"] ? process.env[opts["password-env"]] : opts.password;
  if (!opts.user || !password) throw new Error("--user and --password (or --password-env) are required");
  if ((await hasRealData(to)) && !opts.force) {
    throw new Error(`Company ${to} already has data that this script did not create. Use another --to, or --force if you are sure.`);
  }
  const count = (v, dflt) => (String(v ?? "").toLowerCase() === "all" ? 0 : Math.max(0, Number(v ?? dflt) | 0) || -1);
  const nItems = count(opts.items, 300); // 0 = all, -1 = none
  const nCust = count(opts.customers, 30);

  await Counter.updateOne({ _id: markerId(to) }, { $set: { seq: 1 } }, { upsert: true });

  // Items and customers: replaced on every run (only --to's documents),
  // unless --skip-masters.
  const pick = (Model, n, sort) => (n < 0 ? [] : Model.find({ comp_code: from }).sort(sort).limit(n).lean());
  let items = [];
  let customers = [];
  if (!opts["skip-masters"]) {
    await ItemMast.deleteMany({ comp_code: to });
    await CustMast.deleteMany({ comp_code: to });
    items = await pick(ItemMast, nItems, { item_name: 1 });
    if (items.length) await ItemMast.insertMany(items.map((i) => ({ ...strip(i), comp_code: to, last_synced_at: now })));
    customers = await pick(CustMast, nCust, { cust_name: 1 });
    if (customers.length) {
      await CustMast.collection.insertMany(
        customers.map((c) => ({ ...strip(c), comp_code: to, Old_bal: 0, last_synced_at: now, createdAt: now, updatedAt: now }))
      );
    }
  }

  // The rep (bcrypt hash; the password is never printed or stored in clear).
  const user_id = String(opts.user).trim();
  await UserMast.updateOne(
    { comp_code: to, user_id },
    { $set: { user_name: user_id, user_password: await bcrypt.hash(String(password), 10), user_type: "S" } },
    { upsert: true }
  );
  if (opts.device) {
    await WhitelistedDevice.updateOne(
      { comp_code: to, mac_address: String(opts.device).trim() },
      { $set: { label: "E2E test phone", added_by: "create-test-company" } },
      { upsert: true }
    );
  }

  // Company settings through the same code path as POST /sync-compmast.
  const src = (await CompMast.findOne({ comp_code: from }).lean()) || {};
  const settings = {
    comp_name: `TEST ${to}${src.comp_name ? ` (copy of ${src.comp_name})` : ""}`,
    comp_address_one: src.comp_address_one ?? "Test address",
    comp_address_two: src.comp_address_two ?? "",
    comp_phone: src.comp_phone ?? "",
    // --gst none: no GST type yet (bills are refused with 409 until it is synced).
    ...(String(opts.gst).toLowerCase() === "none" ? {} : { gst_type: String(opts.gst || "N").toUpperCase() }),
    modules: opts.modules || "O,B",
    prefix: opts.prefix ?? "TEST-",
    bill_format: opts.format ?? "000",
    inv_msgs: "Test bill — not valid for tax.",
    ...(opts.gstin ? { comp_gst_num: opts.gstin } : {}),
  };
  const { next_bill_no } = await saveCompanySettings(to, settings, now);
  return {
    to, from, user: user_id, device: !!opts.device, next_bill_no,
    items: opts["skip-masters"] ? await ItemMast.countDocuments({ comp_code: to }) : items.length,
    customers: opts["skip-masters"] ? await CustMast.countDocuments({ comp_code: to }) : customers.length,
  };
}

/** Deletes everything for --to (only --to). Needs an open mongoose connection. */
export async function removeTestCompany(opts) {
  const to = String(opts.to || "").trim();
  checkTo(to);
  if ((await hasRealData(to)) && !opts.force) {
    throw new Error(`Company ${to} was not created by this script and has data. Refusing to delete it without --force.`);
  }
  const removed = {};
  for (const [label, Model] of PER_COMPANY) removed[label] = (await Model.deleteMany({ comp_code: to })).deletedCount;
  removed.counters = (
    await Counter.deleteMany({ _id: { $in: [`ord_no:${to}`, markerId(to)] } })
  ).deletedCount + (await Counter.deleteMany({ _id: { $regex: `^bill:${esc(to)}:` } })).deletedCount;
  return removed;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    await mongoose.connect(process.env.MONGO_URI || "mongodb://127.0.0.1:27018/ezbiz", { serverSelectionTimeoutMS: 10000 });
    console.log(`Database: ${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`);
    if (opts.remove) {
      const r = await removeTestCompany(opts);
      console.log(`Removed ${opts.to}:`, r);
    } else {
      const r = await createTestCompany(opts);
      console.log(`Created ${r.to} from ${r.from}: ${r.items} items, ${r.customers} customers (Old_bal 0), user ${r.user}${r.device ? ", device whitelisted" : ", no device yet (re-run with --device)"}`);
      console.log(`Next bill number: ${r.next_bill_no}`);
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}
