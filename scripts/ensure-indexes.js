// Creates every index the models declare that is missing in the database.
// Never drops or changes an existing index (unlike syncIndexes). Idempotent:
// safe to run on every release. Mongoose also builds missing indexes at
// startup (autoIndex), but failures there are silent — e.g. duplicate
// comp_code rows would quietly leave the unique CompMast index missing. This
// script reports them and exits 1.
//
//   node scripts/ensure-indexes.js        (MONGO_URI from the environment / .env)
import dotenv from "dotenv";
import mongoose from "mongoose";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

dotenv.config();

const MODELS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "models");

const keyOf = (spec) => JSON.stringify(spec);

// Explicit list: models/ also holds addcustdata.js, a data script that
// connects and writes when imported.
export const MODEL_FILES = [
  "Admin.js", "BillTrxFile.js", "BillTrxMast.js", "CompMast.js", "Counter.js", "CustMast.js",
  "ItemMast.js", "OrdMast.js", "OrdTrxfile.js", "UserMast.js", "WhitelistedDevice.js",
];

/** Imports every model so mongoose knows all schemas. */
export async function loadModels() {
  const models = [];
  for (const f of MODEL_FILES) {
    models.push((await import(pathToFileURL(path.join(MODELS_DIR, f)).href)).default);
  }
  return models;
}

/** Returns [{ model, created: [index keys], failed: [{ index, error }] }]. */
export async function ensureIndexes(models) {
  const report = [];
  for (const Model of models) {
    const existing = await Model.collection.indexes().catch(() => []); // collection may not exist yet
    const have = new Set(existing.map((i) => keyOf(i.key)));
    const created = [];
    const failed = [];
    for (const [fields, options] of Model.schema.indexes()) {
      if (have.has(keyOf(fields))) continue;
      try {
        await Model.collection.createIndex(fields, { background: true, ...options });
        created.push(keyOf(fields));
      } catch (err) {
        failed.push({ index: keyOf(fields), error: err.codeName || err.message });
      }
    }
    report.push({ model: Model.modelName, collection: Model.collection.collectionName, created, failed });
  }
  return report;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    await mongoose.connect(process.env.MONGO_URI || "mongodb://127.0.0.1:27017/ezbiz", { autoIndex: false, serverSelectionTimeoutMS: 10000 });
    console.log(`Database: ${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`);
    const report = await ensureIndexes(await loadModels());
    let failures = 0;
    for (const r of report) {
      const parts = [`${r.collection}: ${r.created.length ? `created ${r.created.join(", ")}` : "all present"}`];
      for (const f of r.failed) parts.push(`FAILED ${f.index} (${f.error})`);
      failures += r.failed.length;
      console.log(parts.join("; "));
    }
    if (failures) {
      console.error(`${failures} index(es) could not be created — fix the data (e.g. duplicates) and run again.`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}
