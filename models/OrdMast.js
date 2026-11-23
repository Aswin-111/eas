import mongoose from "mongoose";


const ordMastSchema = new mongoose.Schema(
  {
    comp_code: { type: String, required: true },
    ord_no: { type: Number, required: true },
    ord_date: { type: String },
    ord_time: { type: String },
    act_code: { type: String },
    act_name: { type: String },
    act_address: { type: String },
    act_phone: { type: String },
    act_area: { type: String },
    act_type: { type: String },
    trx_disc: { type: Number },
    trx_total: { type: Number },
    trx_netamount: { type: Number },
    status_flag: { type: String, default: "N" },
    // Optional idempotency key the app sends per cart submit (reused on retry)
    client_order_id: { type: String },
    line_count: { type: Number },
    // Short-lived edit lock so concurrent PUTs can't interleave line writes
    edit_lock: { type: String },
    edit_lock_until: { type: Date },
    user_code: { type: String },
    user_name: { type: String },
    lat_long: { type: String },
    system_name: { type: String },
  },
  {
    timestamps: true,
  }
);

ordMastSchema.index({ comp_code: 1, ord_no: 1 }, { unique: true });
ordMastSchema.index(
  { comp_code: 1, client_order_id: 1 },
  { unique: true, partialFilterExpression: { client_order_id: { $type: "string" } } }
);
// order-reports: a rep's orders by date; pending-orders by status; VB6 pulls.
ordMastSchema.index({ comp_code: 1, user_code: 1, ord_date: -1, ord_no: -1 });
// order-reports pages a rep's orders newest first (sort on createdAt).
ordMastSchema.index({ comp_code: 1, user_code: 1, createdAt: -1 });
ordMastSchema.index({ comp_code: 1, status_flag: 1, ord_no: 1 });
ordMastSchema.index({ comp_code: 1, updatedAt: 1, _id: 1 });
ordMastSchema.index({ comp_code: 1, _id: 1 });

const OrdMast = mongoose.model("OrdMast", ordMastSchema);

export default OrdMast;
