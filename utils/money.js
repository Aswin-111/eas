// Canonical order money maths. ONE formula for create, update, details,
// reports, PDF and the read-only checker.
//
// It reproduces EXACTLY what the ezbiz app cart computed at order creation
// (ezbiz/lib/pages/userdetail.dart _collectUpdatedItem), because that is what
// customers were billed:
//
//   base     = rate - (rate * disc / 100)
//   subtotal = (base + (base * tax / 100)) * qty      -> rounded to 2 dp
//
// Rounding is "toFixed(2) of the IEEE double", which is what Dart's
// toStringAsFixed(2) does; the same expression evaluated in the same order
// gives the same double in JS and Dart. Amounts are converted to integer
// paise straight from the fixed-point string (no float maths after that),
// lines are rounded individually and then summed in paise.
//
// Cess and free quantity do NOT change the amount: the app cart never
// charged them. (Changing that changes customer bills -> needs owner approval.)
//
// The Dart port lives in ezbiz/lib/helper/money.dart. Both are checked
// against tests/fixtures/money-vectors.json.

export const LIMITS = Object.freeze({
  MAX_RATE: 1e9,
  MAX_QTY: 1e7,
  MAX_LINE_AMOUNT: 1e11, // ₹100 billion per line
});

/** Round a double to paise the way the app does (toFixed(2)) -> integer paise. */
export function toPaise(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) throw new RangeError("amount is not finite");
  if (Math.abs(n) >= 1e15) throw new RangeError("amount too large");
  const neg = n < 0;
  const s = Math.abs(n).toFixed(2); // exact decimal rounding of the double
  const [whole, frac] = s.split(".");
  const paise = Number(whole) * 100 + Number(frac);
  return neg && paise !== 0 ? -paise : paise;
}

/** Integer paise -> rupees as a JS number (nearest double, e.g. 30 -> 0.3). */
export function fromPaise(paise) {
  return paise / 100;
}

const num = (v, fallback = 0) => {
  if (v === null || v === undefined || v === "") return fallback;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  return n;
};

/**
 * Compute one line. Inputs are numbers (already validated).
 * Returns integer-paise amounts plus rupee convenience fields.
 */
export function computeLine({ qty, rate, tax = 0, disc = 0, cess = 0, free = 0 }) {
  const base = rate - (rate * disc / 100);
  const gross = (base + (base * tax / 100)) * qty;

  const total_paise = toPaise(gross);
  const taxable_paise = toPaise(base * qty);
  const tax_paise = total_paise - taxable_paise;
  const disc_paise = toPaise(rate * disc / 100 * qty);
  const netrate = rate + (rate * tax / 100);

  return {
    qty,
    rate,
    tax,
    disc,
    cess,
    free,
    netrate,
    total_paise,
    taxable_paise,
    tax_paise,
    disc_paise,
    total: fromPaise(total_paise),
  };
}

/** Compute an order from already-validated lines. */
export function computeOrder(lines) {
  const computed = lines.map((l) => computeLine(l));
  const sum = (k) => computed.reduce((acc, l) => acc + l[k], 0);
  const total_paise = sum("total_paise");
  return {
    lines: computed,
    total_paise,
    taxable_paise: sum("taxable_paise"),
    tax_paise: sum("tax_paise"),
    disc_paise: sum("disc_paise"),
    total_qty: computed.reduce((acc, l) => acc + l.qty, 0),
    trx_total: fromPaise(total_paise),
  };
}

/**
 * Validate + normalise one raw line coming from a client.
 * Accepts the field aliases both app screens send:
 *   create: qty, item_price1, item_tax, item_disc, item_cess, free
 *   update: qty, price,       tax,      discount,  cess,      free/item_free
 * `fallback` supplies stored values for fields an old app omits (update path).
 * Returns { line } or { error }.
 */
export function normaliseLine(raw, index, fallback = {}) {
  const pick = (...keys) => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== "") return raw[k];
    }
    return undefined;
  };
  const label = `line ${index + 1}`;

  const fields = {
    qty: [pick("qty"), fallback.qty],
    rate: [pick("item_price1", "price", "item_price", "rate"), fallback.rate],
    tax: [pick("item_tax", "tax"), fallback.tax ?? 0],
    disc: [pick("item_disc", "discount", "disc"), fallback.disc ?? 0],
    cess: [pick("item_cess", "cess"), fallback.cess ?? 0],
    free: [pick("item_free", "free"), fallback.free ?? 0],
  };

  const out = {};
  for (const [name, [value, fb]] of Object.entries(fields)) {
    if (value !== undefined && typeof value === "object") {
      return { error: `${label}: ${name} must be a number` };
    }
    const n = value === undefined ? (fb === undefined ? undefined : num(fb)) : num(value);
    if (n === undefined) return { error: `${label}: ${name} is required` };
    if (!Number.isFinite(n)) return { error: `${label}: ${name} must be a number` };
    out[name] = n;
  }

  // qty 0 is allowed: the old app sends free-only lines (qty 0, free N) and
  // main saved them as zero-amount lines (backward compatibility).
  if (out.qty < 0) return { error: `${label}: quantity cannot be negative` };
  if (out.qty > LIMITS.MAX_QTY) return { error: `${label}: quantity is too large` };
  if (out.rate < 0) return { error: `${label}: rate cannot be negative` };
  if (out.rate > LIMITS.MAX_RATE) return { error: `${label}: rate is too large` };
  if (out.disc < 0 || out.disc > 100) return { error: `${label}: discount must be between 0 and 100%` };
  if (out.tax < 0 || out.tax > 100) return { error: `${label}: tax must be between 0 and 100%` };
  if (out.cess < 0) return { error: `${label}: cess cannot be negative` };
  if (out.free < 0) return { error: `${label}: free quantity cannot be negative` };
  // Keep every amount far below the exact-integer range used for paise.
  if (out.rate * out.qty * (1 + out.tax / 100) >= LIMITS.MAX_LINE_AMOUNT) {
    return { error: `${label}: line amount is too large` };
  }

  return { line: out };
}
