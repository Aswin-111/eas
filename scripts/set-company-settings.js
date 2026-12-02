// Set a company's billing-mode settings from the command line (the same
// fields and validation as POST /sync-compmast), then print the next bill
// number. For testing until the billing software sends /sync-compmast.
//
//   node scripts/set-company-settings.js --comp 110111 --modules O,B \
//     --gst_type R --comp_gst_num 27AAPFU0939F1ZV --prefix S- --bill_format 000
//
// Any CompMast field can be given as --<field> <value>; "--x=" sets "".
// MONGO_URI comes from the environment / .env (never printed).
import dotenv from "dotenv";
import mongoose from "mongoose";
import { pathToFileURL } from "url";
import { saveCompanySettings } from "../services/companyService.js";

dotenv.config();

/** "--comp 110111 --modules O,B --x=1" → { comp, modules, x }. */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`Unexpected argument: ${a}`);
    const eq = a.indexOf("=");
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`Missing value for ${a}`);
      out[a.slice(2)] = v;
      i++;
    }
  }
  return out;
}

/** Save settings for --comp; returns { settings, next_bill_no }. Needs an open mongoose connection. */
export async function runSetCompanySettings(argv, now = new Date()) {
  const { comp, ...fields } = parseArgs(argv);
  if (!comp) throw new Error("--comp <comp_code> is required");
  return saveCompanySettings(String(comp).trim(), fields, now);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    await mongoose.connect(process.env.MONGO_URI || "mongodb://127.0.0.1:27017/ezbiz", { serverSelectionTimeoutMS: 10000 });
    const { settings, next_bill_no } = await runSetCompanySettings(process.argv.slice(2));
    console.log(`Saved settings for ${settings.comp_code}: modules=${settings.modules.join(",")} gst_type=${settings.gst_type}`);
    console.log(`Next bill number: ${next_bill_no}`);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}
