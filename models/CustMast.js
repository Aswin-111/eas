// models/CustMast.js
import mongoose from "mongoose";

const custMastSchema = new mongoose.Schema(
  {
    comp_code: { type: String, required: true },
    cust_code: { type: String, required: true },
    cust_name: { type: String, required: true },
    cust_address: { type: String },
    cust_phone: { type: String },
    cust_area: { type: String },
    cust_type: { type: String, default: "R" },
    cust_gst: { type: String },
    Old_bal: { type: Number },
    // Set by /sync-custmast: bills imported after this are not yet in Old_bal.
    last_synced_at: { type: Date },
  },
  {
    timestamps: true,
  }
);

custMastSchema.index({ comp_code: 1, cust_code: 1 }, { unique: true });
custMastSchema.index({ comp_code: 1, cust_name: 1 }); // for alphabetical listing
// /allcust sorts with a case-insensitive collation; only an index with the
// same collation can serve that query (comp_code bounds + ordered by name).
custMastSchema.index(
  { comp_code: 1, cust_name: 1 },
  { name: "comp_code_1_cust_name_1_ci", collation: { locale: "en", strength: 2 } }
);
// Same, with the _id tie-breaker /allcust now sorts by (stable paging).
custMastSchema.index(
  { comp_code: 1, cust_name: 1, _id: 1 },
  { name: "comp_code_1_cust_name_1__id_1_ci", collation: { locale: "en", strength: 2 } }
);

const CustMast = mongoose.model("CustMast", custMastSchema);

export default CustMast;