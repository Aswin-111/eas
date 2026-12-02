// Pure billing helpers: financial year, bill number, GSTIN, tax summary,
// amount in words. All money is integer paise from utils/money.js.

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata, no DST

/** Calendar parts of `date` in Asia/Kolkata (the server runs in UTC). */
export function istParts(date = new Date()) {
  const d = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hh: d.getUTCHours(),
    mm: d.getUTCMinutes(),
    ss: d.getUTCSeconds(),
  };
}

const p2 = (n) => String(n).padStart(2, "0");

/** "YYYY-MM-DD" and "HH:MM:SS" in IST. */
export function istDateTime(date = new Date()) {
  const p = istParts(date);
  return { date: `${p.year}-${p2(p.month)}-${p2(p.day)}`, time: `${p2(p.hh)}:${p2(p.mm)}:${p2(p.ss)}` };
}

/** Financial year (1 April – 31 March, IST) label "YY-YY", e.g. 2026-27 → "26-27". */
export function finYearLabel(date = new Date()) {
  const { year, month } = istParts(date);
  const start = month >= 4 ? year : year - 1;
  return `${p2(start % 100)}-${p2((start + 1) % 100)}`;
}

export const BILL_NO_MAX = 16;
export const SAFE_CODE = /^[A-Za-z0-9/-]*$/; // prefix and separator characters
export const ZERO_PATTERN = /^0*$/;

/** prefix + seq padded to bill_format's length + separator + year label. */
export function formatBillNo({ prefix = "", bill_format = "", bill_fy_separator = "/" } = {}, seq, fyLabel) {
  const width = ZERO_PATTERN.test(bill_format || "") ? (bill_format || "").length : 0;
  return `${prefix || ""}${String(seq).padStart(width, "0")}${bill_fy_separator ?? "/"}${fyLabel}`;
}

// ---- GSTIN ----------------------------------------------------------------

export const STATE_NAMES = Object.freeze({
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh",
  "05": "Uttarakhand", "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh",
  "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur",
  "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal",
  "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat",
  "25": "Daman and Diu", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra",
  "28": "Andhra Pradesh (old)", "29": "Karnataka", "30": "Goa", "31": "Lakshadweep", "32": "Kerala",
  "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands", "36": "Telangana",
  "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory",
});

const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GSTIN_CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(v / 36) + (v % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
}

/** Normalised GSTIN (trimmed, uppercase). */
export const normGstin = (v) => (v === undefined || v === null ? "" : String(v).trim().toUpperCase());

/** A valid 15-character GSTIN: shape, known state code and check character. */
export function isValidGstin(value) {
  const g = normGstin(value);
  return GSTIN_SHAPE.test(g) && Object.hasOwn(STATE_NAMES, g.slice(0, 2)) && gstinCheckChar(g.slice(0, 14)) === g[14];
}

/** { code, name } from a valid GSTIN, else null. */
export function gstinState(value) {
  if (!isValidGstin(value)) return null;
  const code = normGstin(value).slice(0, 2);
  return { code, name: STATE_NAMES[code] };
}

// ---- Tax summary ----------------------------------------------------------

/**
 * Tax summary for a bill from money.js computed lines.
 * gst_type R: per tax rate { rate, taxable, cgst, sgst } (same state; CGST
 * takes the odd paisa) or { rate, taxable, igst } (inter-state).
 * C and N: no tax lines. Totals are identical in all three.
 */
export function taxSummary(computedLines, { gst_type = "N", interState = false } = {}) {
  const total_paise = computedLines.reduce((a, l) => a + l.total_paise, 0);
  const base = { total_paise, total: total_paise / 100, rates: [] };
  if (gst_type !== "R") return { ...base, taxable_paise: total_paise, tax_paise: 0, kind: "NONE" };

  const byRate = new Map();
  for (const l of computedLines) {
    const r = byRate.get(l.tax) || { rate: l.tax, taxable_paise: 0, tax_paise: 0 };
    r.taxable_paise += l.taxable_paise;
    r.tax_paise += l.total_paise - l.taxable_paise;
    byRate.set(l.tax, r);
  }
  const rates = [...byRate.values()]
    .sort((a, b) => a.rate - b.rate)
    .map((r) => {
      const out = { rate: r.rate, taxable_paise: r.taxable_paise, tax_paise: r.tax_paise };
      if (interState) {
        out.igst_paise = r.tax_paise;
      } else {
        out.sgst_paise = Math.floor(r.tax_paise / 2);
        out.cgst_paise = r.tax_paise - out.sgst_paise; // CGST takes the odd paisa
      }
      for (const k of Object.keys(out)) if (k.endsWith("_paise")) out[k.replace("_paise", "")] = out[k] / 100;
      return out;
    });
  const taxable_paise = rates.reduce((a, r) => a + r.taxable_paise, 0);
  const tax_paise = rates.reduce((a, r) => a + r.tax_paise, 0);
  return { ...base, rates, taxable_paise, tax_paise, kind: interState ? "IGST" : "CGST_SGST" };
}

// ---- Amount in words (Indian) -----------------------------------------------

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
  "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function below100(n) {
  if (n < 20) return ONES[n];
  return [TENS[Math.floor(n / 10)], ONES[n % 10]].filter(Boolean).join(" ");
}

function below1000(n) {
  const h = Math.floor(n / 100);
  return [h ? `${ONES[h]} Hundred` : "", below100(n % 100)].filter(Boolean).join(" ");
}

/** Whole number in Indian words (crore, lakh, thousand, hundred). */
export function indianWords(n) {
  if (n === 0) return "Zero";
  const crore = Math.floor(n / 1e7);
  const lakh = Math.floor((n % 1e7) / 1e5);
  const thousand = Math.floor((n % 1e5) / 1e3);
  const rest = n % 1e3;
  return [
    crore ? `${indianWords(crore)} Crore` : "",
    lakh ? `${below100(lakh)} Lakh` : "",
    thousand ? `${below100(thousand)} Thousand` : "",
    rest ? below1000(rest) : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** "Rupees Twelve Lakh … and Eighty Nine Paise Only" from integer paise. */
export function amountInWords(paise) {
  const p = Math.round(Math.abs(Number(paise) || 0));
  const rupees = Math.floor(p / 100);
  const ps = p % 100;
  if (rupees === 0 && ps > 0) return `${below100(ps)} Paise Only`;
  const r = `Rupees ${indianWords(rupees)}`;
  return ps > 0 ? `${r} and ${below100(ps)} Paise Only` : `${r} Only`;
}
