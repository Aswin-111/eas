import dotenv from "dotenv";
import connectDB from "./config/db.js";
import { getJwtSecret } from "./config/jwt.js";
import { createApp } from "./createApp.js";
import { describePdfRenderer } from "./controllers/cust.controller.js";

dotenv.config();

// Refuse to start without a real JWT secret (no hard-coded fallback).
try {
  getJwtSecret();
} catch (err) {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
}

const port = Number(process.env.PORT || 8080);
const app = createApp();

connectDB();

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
  console.log(describePdfRenderer());
});
