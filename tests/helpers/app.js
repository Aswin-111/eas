import request from "supertest";
import { createApp } from "../../createApp.js";
import { setBillRenderer } from "../../controllers/cust.controller.js";
import { DEVICE } from "./seed.js";
import { userToken } from "./tokens.js";

// PDF stub: tests never launch Chrome. Returns a tiny valid-looking PDF.
export function stubPdf() {
  const calls = [];
  setBillRenderer(async (comp_code, ord_no, ordMast, trxItems) => {
    calls.push({ comp_code, ord_no, ordMast, trxItems });
    return { pdfBuffer: Buffer.from(`%PDF-1.4 stub ${ord_no}`), renderer: "stub" };
  });
  return calls;
}

export function api() {
  return request(createApp());
}

export function appHeaders(opts = {}) {
  return { Authorization: `Bearer ${userToken(opts)}`, "x-mac-address": opts.device || DEVICE };
}
