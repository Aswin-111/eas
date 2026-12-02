import mongoose from "mongoose";

// Bill lines. status / imported_at mirror the bill so stock can be computed
// from lines alone (one indexed query per item page).
const billTrxFileSchema = new mongoose.Schema(
  {
    comp_code: { type: String, required: true },
    bill_id: { type: mongoose.Schema.Types.ObjectId, required: true },
    bill_no: { type: String, required: true },
    line_no: { type: Number, required: true },
    bill_date: { type: String },
    item_code: { type: String },
    item_name: { type: String },
    item_qty: { type: Number },
    item_free: { type: Number, default: 0 },
    item_mrp: { type: Number },
    item_price: { type: Number }, // tax-exclusive rate
    item_tax: { type: Number },
    item_disc: { type: Number },
    item_cess: { type: Number },
    item_netrate: { type: Number },
    item_offer: { type: String, default: "" },
    item_uom: { type: String, default: "" },
    hsn_code: { type: String, default: "" },
    taxable: { type: Number },
    tax_amount: { type: Number },
    trx_total: { type: Number },
    status: { type: String, default: "N" },
    imported_at: { type: Date, default: null },
  },
  { timestamps: true, collection: "billtrxfile" }
);

billTrxFileSchema.index({ comp_code: 1, bill_no: 1, line_no: 1 }, { unique: true });
billTrxFileSchema.index({ bill_id: 1, line_no: 1 });
// stock (lines not yet reflected by the billing software)
billTrxFileSchema.index({ comp_code: 1, item_code: 1, status: 1, imported_at: 1 });
// pulls
billTrxFileSchema.index({ comp_code: 1, updatedAt: 1, _id: 1 });
billTrxFileSchema.index({ comp_code: 1, _id: 1 });

export default mongoose.models.BillTrxFile || mongoose.model("BillTrxFile", billTrxFileSchema);
