import mongoose from "mongoose";

// Original fields keep their names and types. Billing-mode settings
// (billing_mode_spec.md) are optional; a company without `modules` behaves
// like today (orders only). Settings are written by POST /sync-compmast and
// scripts/set-company-settings.js through findOneAndUpdate (upsert), so
// partial records are expected.
const CompMastSchema = new mongoose.Schema({
  comp_code: { type: String, required: true },
  comp_name: { type: String, required: true },
  comp_address_one: { type: String, required: true },
  comp_address_two: { type: String, required: true },
  comp_phone: { type: String, required: true },
  comp_email: { type: String, required: true },
  comp_gst_num: { type: String, required: true },
  price_inc: { type: Boolean, required: true },
  gst_type: { type: String, required: true },
  prefix: { type: String, required: true },
  suffix: { type: String, required: true },

  inv_msgs: { type: String, required: true },
  fin_year: { type: String, required: true },

  // ---- billing mode ----
  modules: { type: [String], default: undefined }, // ["O"], ["B"], ["O","B"]
  bill_format: { type: String }, // zero pattern: "", "0", "00", "000", …
  bill_fy_separator: { type: String },
  bill_start_no: { type: Number },
  bill_restart_each_fy: { type: Boolean },
  bank_name: { type: String },
  bank_acc_no: { type: String },
  bank_ifsc: { type: String },
  upi_id: { type: String },
  settings_updated_at: { type: Date },
  // Last change to `modules`: when, who, and from where ("admin" = Whitelist
  // Admin, "billing" = POST /sync-compmast from the billing software).
  modules_updated_at: { type: Date },
  modules_updated_by: { type: String },
  modules_updated_src: { type: String },
});

CompMastSchema.index({ comp_code: 1 }, { unique: true });

export default mongoose.models.CompMast || mongoose.model("CompMast", CompMastSchema);
