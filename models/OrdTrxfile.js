import mongoose from "mongoose";

const ordTrxfileSchema = new mongoose.Schema(
  {
    comp_code: { type: String, required: true },
    ord_no: { type: Number, required: true },
    line_no: { type: Number, required: true },
    ord_date: { type: String },
    item_code: { type: String },
    item_name: { type: String },
    item_qty: { type: Number },
    item_mrp: { type: Number },
    item_price: { type: Number },
    item_tax: { type: Number },
    item_disc: { type: Number },
    item_cess: { type: Number },
    trx_total: { type: Number },
    status_flag: { type: String },
    // Optional fields the app sends (added for edit round-trips; defaults keep old docs valid)
    item_free: { type: Number, default: 0 }, // free (uncharged) quantity
    item_offer: { type: String, default: "" }, // "Offer Remark" free text
    item_netrate: { type: Number }, // tax-inclusive unit rate shown in the app
    item_uom: { type: String, default: "" },
    hsn_code: { type: String, default: "" },
  },
  {
    timestamps: true,
  }
);

// VB6 pulls page by updatedAt/_id within a company.
ordTrxfileSchema.index({ comp_code: 1, updatedAt: 1, _id: 1 });
ordTrxfileSchema.index({ comp_code: 1, _id: 1 });

ordTrxfileSchema.index(
  { comp_code: 1, ord_no: 1, line_no: 1 },
  { unique: true }
);

const OrdTrxfile = mongoose.model("OrdTrxfile", ordTrxfileSchema);
export default OrdTrxfile;
