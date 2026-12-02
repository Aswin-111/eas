import dotenv from "dotenv";
import connectDB from "./config/db.js";
import { getJwtSecret } from "./config/jwt.js";
import { createApp } from "./createApp.js";
import { startServer } from "./config/listen.js";
import { describePdfRenderer } from "./controllers/cust.controller.js";

dotenv.config();

// Refuse to start without a real JWT secret (no hard-coded fallback).
try {
  getJwtSecret();
} catch (err) {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
}

const app = createApp();

connectDB();

startServer(app)
  .then((server) => {
    const { address, port } = server.address();
    console.log(`Server is running on ${address}:${port}`);
    console.log(describePdfRenderer());
  })
  .catch((err) => {
    console.error(`FATAL: could not listen: ${err.message}`);
    process.exit(1);
  });
