import mongoose from "mongoose";

// Atomic per-company sequences (order numbers). _id = "ord_no:<comp_code>".
const counterSchema = new mongoose.Schema({
  _id: { type: String },
  seq: { type: Number, default: 0 },
});

const Counter = mongoose.models.Counter || mongoose.model("Counter", counterSchema);
export default Counter;
