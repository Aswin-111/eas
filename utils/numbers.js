// Number fields in rows from the billing program's sync.
//
// - A missing key is left out, so $set keeps the stored value (partial update).
// - "" or null means "no value" → 0. A numeric field never stores null.
// - Thousands separators are stripped before parsing: "1,200.00" → 1200,
//   "1,20,000" → 120000.
// - Anything else that isn't a number is left as is: mongoose can't cast it,
//   the row is skipped and reported in the batch errors.

/** Paths of a mongoose model whose schema type is Number. */
export function numericPaths(model) {
  return Object.entries(model.schema.paths)
    .filter(([, p]) => p.instance === "Number")
    .map(([k]) => k);
}

// Western (1,200,000.50) or Indian (1,20,000.50) digit grouping. A comma
// decimal like "12,50" matches neither and is rejected, never read as 1250.
const GROUPED = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/;

export function cleanNumber(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  const t = GROUPED.test(trimmed) ? trimmed.replace(/,/g, "") : trimmed;
  if (t === "") return 0;
  const n = Number(t);
  return Number.isFinite(n) ? n : value;
}

/** Copy of `row` with every present numeric field cleaned. */
export function cleanNumericFields(row, paths) {
  const out = { ...row };
  for (const p of paths) if (Object.prototype.hasOwnProperty.call(out, p)) out[p] = cleanNumber(out[p]);
  return out;
}
