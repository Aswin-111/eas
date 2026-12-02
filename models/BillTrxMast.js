import mongoose from "mongoose";

// One bill (billing mode). Immutable for reps; only the billing software
// changes `status` (N → Y imported, C cancelled). Amounts are stored both in
// rupees (as the order collections do) and in exact integer paise.
const billTrxMastSchema = new mongoose.Schema(
  {
    comp_code: { type: String, required: true },
    bill_no: { type: String, required: true },
    bill_seq: { type: Number, required: true },
    fin_year: { type: String, required: true }, // "26-27"
    bill_date: { type: String }, // IST "YYYY-MM-DD"
    bill_time: { type: String }, // IST "HH:MM:SS"
    status: { type: String, default: "N" }, // N, Y, C
    status_reason: { type: String },
    imported_at: { type: Date, default: null },
    placeholder: { type: Boolean }, // a number taken but the bill not saved (status C)

    gst_type: { type: String }, // snapshot: R, C, N
    company: { type: mongoose.Schema.Types.Mixed }, // snapshot
    act_code: { type: String },
    customer: { type: mongoose.Schema.Types.Mixed }, // snapshot
    place_of_supply: { type: mongoose.Schema.Types.Mixed },
    inter_state: { type: Boolean },
    tax_summary: { type: mongoose.Schema.Types.Mixed },

    trx_total: { type: Number },
    trx_netamount: { type: Number },
    trx_disc: { type: Number }, // total of line discounts, information only
    total_paise: { type: Number },
    taxable_paise: { type: Number },
    tax_paise: { type: Number },
    disc_paise: { type: Number },
    amount_in_words: { type: String },

    pay_mode: { type: String }, // CASH, UPI, CREDIT
    amount_received: { type: Number },
    received_paise: { type: Number },
    balance_before: { type: Number },
    balance_after: { type: Number },

    client_bill_id: { type: String },
    user_code: { type: String },
    user_name: { type: String },
    line_count: { type: Number },
  },
  { timestamps: true, collection: "billtrxmast" }
);

billTrxMastSchema.index({ comp_code: 1, fin_year: 1, bill_seq: 1 }, { unique: true });
billTrxMastSchema.index({ comp_code: 1, bill_no: 1 }, { unique: true });
billTrxMastSchema.index(
  { comp_code: 1, client_bill_id: 1 },
  { unique: true, partialFilterExpression: { client_bill_id: { $type: "string" } } }
);
// pending-bills; balance (bills not yet reflected by the billing software)
billTrxMastSchema.index({ comp_code: 1, status: 1, imported_at: 1 });
billTrxMastSchema.index({ comp_code: 1, act_code: 1, status: 1, imported_at: 1 });
// bill-reports (a rep's bills, newest first)
billTrxMastSchema.index({ comp_code: 1, user_code: 1, createdAt: -1 });
// pulls
billTrxMastSchema.index({ comp_code: 1, updatedAt: 1, _id: 1 });
billTrxMastSchema.index({ comp_code: 1, _id: 1 });

export default mongoose.models.BillTrxMast || mongoose.model("BillTrxMast", billTrxMastSchema);
