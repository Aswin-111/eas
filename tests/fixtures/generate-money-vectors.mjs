// Regenerates money-vectors.json. Expected line totals come from the ORIGINAL
// app cart expression (userdetail.dart) — the reference customers were billed.
// Run: node tests/fixtures/generate-money-vectors.mjs  (then copy to ezbiz/test/fixtures/
// and update the SHA-256 constants in both test suites).
import fs from "node:fs";
const paise = (x) => { const s = Math.abs(x).toFixed(2).split("."); const p = Number(s[0]) * 100 + Number(s[1]); return x < 0 && p ? -p : p; };
const cart = ({ rate, tax, disc, qty }) => { const t = rate - (rate * disc / 100); return paise((t + (t * tax / 100)) * qty); };
const L = (rate, tax, disc, qty, cess = 0, free = 0) => ({ qty, rate, tax, disc, cess, free });
const cases = [
  ["cart A: 8-line test cart", [L(1.3,5,0,1), L(84.75,18,0,3), L(250,12,10,2), L(45.5,5,0,1.5), L(20,5,0,10,0,2), L(99.99,12,2.5,4), L(150,28,0,1,12), L(1.65,5,0,2)]],
  ["cart B: half-paisa lines", [L(1.3,5,0,1), L(1.65,5,0,2), L(1.3,5,0,3)]],
  ["cart C: cess line (cess not charged)", [L(150,28,0,1,12)]],
  ["fractional qty 0.5", [L(80,5,0,0.5)]],
  ["fractional qty 2.75", [L(33.33,12,0,2.75)]],
  ["fractional qty 0.001", [L(1234.56,18,0,0.001)]],
  ["100% discount", [L(500,18,100,3)]],
  ["100% discount mixed", [L(500,18,100,3), L(10,5,0,1)]],
  ["free goods only change nothing", [L(20,5,0,10,0,2), L(20,5,0,10,0,0)]],
  ["large free qty", [L(12.5,12,0,24,0,100)]],
  ["cess 1%", [L(99,28,0,2,1)]],
  ["cess with discount", [L(1000,28,5,1,60)]],
  ["large amount", [L(999999.99,18,0,1000)]],
  ["large qty", [L(0.37,5,0,250000)]],
  ["zero tax", [L(25,0,0,4)]],
  ["zero rate", [L(0,18,0,5)]],
  ["tiny rate", [L(0.01,5,0,1)]],
  ["tax 28", [L(84.38,28,0,7)]],
  ["discount 33.33", [L(149,12,33.33,3)]],
  ["discount 2.5 rep rate", [L(99.99,12,2.5,4)]],
  ["netrate 100 incl 18%", [L(84.75,18,0,1)]],
  ["netrate 100 incl 18% x3", [L(84.75,18,0,3)]],
  ["wholesale 112 incl 18% x3", [L(94.92,18,0,3)]],
  ["rounding edge 1.10@5 x3", [L(1.1,5,0,3)]],
  ["rounding edge 1.80@5 x1.5", [L(1.8,5,0,1.5)]],
  ["many lines", Array.from({ length: 40 }, (_, i) => L(Number((1 + i * 3.17).toFixed(2)), [0,5,12,18,28][i % 5], [0,2.5,5,10][i % 4], 1 + (i % 7)))],
  ["empty-ish single line qty 1", [L(10,5,0,1)]],
  ["tax 5 disc 10 qty 12", [L(42.86,5,10,12)]],
  // Owner-approved re-open fix: re-opening a cart item keeps the saved rate.
  ["re-open: 118 incl 18% x1 stays 118.00", [L(100,18,0,1)]],
  ["re-open: 105 incl 5% x3 stays 315.00", [L(100,5,0,3)]],
  ["re-open: 56 incl 12% x10 stays 560.00", [L(50,12,0,10)]],
  ["re-open: 84.75 rate (100 incl 18%) x3", [L(84.75,18,0,3)]],
  // Old app free-only line: qty 0, free 5 -> zero-amount line
  ["free-only line qty 0", [L(50,5,0,0,0,5), L(100,18,0,2)]],
];
const vectors = cases.map(([name, lines]) => {
  const line_totals_paise = lines.map(cart);
  const taxable = lines.map((l) => paise((l.rate - (l.rate * l.disc / 100)) * l.qty));
  const disc = lines.map((l) => paise(l.rate * l.disc / 100 * l.qty));
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  return { name, lines, expected: { line_totals_paise, total_paise: sum(line_totals_paise), taxable_paise: sum(taxable), tax_paise: sum(line_totals_paise) - sum(taxable), disc_paise: sum(disc) } };
});
fs.writeFileSync(new URL("./money-vectors.json", import.meta.url), JSON.stringify({ version: 1, vectors }, null, 2) + "\n");
console.log(`${vectors.length} vectors written`);
