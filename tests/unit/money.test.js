import { describe, it, expect } from "vitest";
import fs from "node:fs";
import crypto from "node:crypto";
import fc from "fast-check";
import { computeLine, computeOrder, normaliseLine, toPaise, fromPaise, LIMITS } from "../../utils/money.js";

// Same constant as ezbiz/test/money_test.dart. A drifted copy fails both suites.
const VECTORS_SHA256 = "e66a4c2f06925e9a237ff8b23875c1963faa901784adc673b5306d244fed5dd2";
const raw = fs.readFileSync(new URL("../fixtures/money-vectors.json", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const { vectors } = JSON.parse(raw);

// The original app cart expression (userdetail.dart) — the billing reference.
const cartPaise = ({ rate, tax, disc, qty }) => {
  const t = rate - (rate * disc / 100);
  return Math.round(Number(((t + (t * tax / 100)) * qty).toFixed(2)) * 100);
};

describe("money vectors (shared with the Dart port)", () => {
  it("fixture file is the agreed version", () => {
    expect(crypto.createHash("sha256").update(raw).digest("hex")).toBe(VECTORS_SHA256);
    expect(vectors.length).toBeGreaterThanOrEqual(25);
  });

  for (const v of vectors) {
    it(v.name, () => {
      const order = computeOrder(v.lines);
      expect(order.lines.map((l) => l.total_paise)).toEqual(v.expected.line_totals_paise);
      expect(order.total_paise).toBe(v.expected.total_paise);
      expect(order.taxable_paise).toBe(v.expected.taxable_paise);
      expect(order.tax_paise).toBe(v.expected.tax_paise);
      expect(order.disc_paise).toBe(v.expected.disc_paise);
    });
  }
});

describe("toPaise / fromPaise", () => {
  it("rounds like Dart toStringAsFixed(2)", () => {
    expect(toPaise(1.365)).toBe(136); // 1.365 is 1.36499999… as a double
    expect(toPaise(0.125)).toBe(13); // exact tie rounds away from zero
    expect(toPaise(-0.125)).toBe(-13);
    expect(toPaise(-0.001)).toBe(0);
    expect(toPaise("12.345")).toBe(1235);
    expect(fromPaise(30)).toBe(0.3);
  });
  it("rejects non-finite and huge values", () => {
    expect(() => toPaise(NaN)).toThrow(RangeError);
    expect(() => toPaise(Infinity)).toThrow(RangeError);
    expect(() => toPaise(1e16)).toThrow(RangeError);
  });
});

describe("computeLine", () => {
  it("matches the cart for a simple line and exposes rupees", () => {
    const l = computeLine({ qty: 3, rate: 84.75, tax: 18, disc: 0 });
    expect(l.total_paise).toBe(30001);
    expect(l.total).toBe(300.01);
    expect(l.taxable_paise + l.tax_paise).toBe(l.total_paise);
  });
  it("ignores cess and free quantity (never charged by the cart)", () => {
    const a = computeLine({ qty: 2, rate: 100, tax: 28 });
    const b = computeLine({ qty: 2, rate: 100, tax: 28, cess: 12, free: 5 });
    expect(b.total_paise).toBe(a.total_paise);
  });
});

describe("normaliseLine validation", () => {
  const ok = (raw, fb) => normaliseLine(raw, 0, fb);
  it("accepts create (app cart) aliases", () => {
    const { line } = ok({ qty: 2, item_price1: 10, item_tax: 5, item_disc: 1, free: 1 });
    expect(line).toEqual({ qty: 2, rate: 10, tax: 5, disc: 1, cess: 0, free: 1 });
  });
  it("accepts update aliases and numeric strings", () => {
    const { line } = ok({ qty: "1.5", price: "20", tax: "12", discount: "0", cess: "1", item_free: "2" });
    expect(line).toEqual({ qty: 1.5, rate: 20, tax: 12, disc: 0, cess: 1, free: 2 });
  });
  it("treats empty/null stored fallbacks as 0", () => {
    const { line } = ok({ qty: 1, price: 10 }, { tax: "", disc: null, cess: undefined, free: "" });
    expect(line).toMatchObject({ tax: 0, disc: 0, cess: 0, free: 0 });
  });
  it("uses stored values for omitted fields (old app PUT)", () => {
    const { line } = ok({ qty: 1, price: 10 }, { tax: 5, disc: 2, free: 3, cess: 0 });
    expect(line).toMatchObject({ tax: 5, disc: 2, free: 3 });
  });
  it.each([
    // qty 0 is accepted (old-app free-only lines, review finding RM1)
    [{ qty: -1, price: 1 }, /quantity cannot be negative/],
    [{ qty: 1e7, price: 1e9 }, /line amount is too large/],
    [{ qty: LIMITS.MAX_QTY + 1, price: 1 }, /quantity is too large/],
    [{ qty: 1, price: -0.01 }, /rate cannot be negative/],
    [{ qty: 1, price: LIMITS.MAX_RATE + 1 }, /rate is too large/],
    [{ qty: 1, price: 1, discount: -0.01 }, /discount must be between/],
    [{ qty: 1, price: 1, discount: 100.01 }, /discount must be between/],
    [{ qty: 1, price: 1, tax: -1 }, /tax must be between/],
    [{ qty: 1, price: 1, tax: 101 }, /tax must be between/],
    [{ qty: 1, price: 1, cess: -1 }, /cess cannot be negative/],
    [{ qty: 1, price: 1, free: -1 }, /free quantity cannot be negative/],
    [{ qty: 1, price: "abc" }, /rate must be a number/],
    [{ qty: 1, price: { $gt: 0 } }, /rate must be a number/],
    [{ qty: NaN, price: 1 }, /qty must be a number/],
    [{ price: 1 }, /qty is required/],
    [{ qty: 1 }, /rate is required/],
  ])("rejects %j", (raw, msg) => {
    expect(ok(raw).error).toMatch(msg);
  });
  it.each([
    [{ qty: 0.001, price: 0 }],
    [{ qty: 0, price: 50, free: 5 }],
    [{ qty: LIMITS.MAX_QTY, price: LIMITS.MAX_RATE / 1e6 }],
    [{ qty: 1, price: 1, discount: 0 }],
    [{ qty: 1, price: 1, discount: 100 }],
    [{ qty: 1, price: 1, tax: 100 }],
  ])("accepts boundary %j", (raw) => {
    expect(ok(raw).error).toBeUndefined();
  });
});

// ---------------- property tests ----------------
const money2 = fc.integer({ min: 0, max: 10_000_000 }).map((p) => p / 100); // 0 .. 100000.00
const pct = fc.constantFrom(0, 2.5, 5, 10, 12.5, 18, 28, 33.33, 50, 100);
const qtyArb = fc.oneof(fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: 100000 }).map((q) => q / 1000));
const lineArb = fc.record({ qty: qtyArb, rate: money2, tax: fc.constantFrom(0, 5, 12, 18, 28), disc: pct, cess: fc.constantFrom(0, 1, 12), free: fc.integer({ min: 0, max: 10 }) });
const cartArb = fc.array(lineArb, { minLength: 1, maxLength: 25 });
const SEED = Number(process.env.FC_SEED || 20261123);
const params = { numRuns: 1000, seed: SEED };

describe(`money properties (fast-check seed ${SEED}, 1000 runs each)`, () => {
  it("line total equals the original cart expression", () => {
    fc.assert(fc.property(lineArb, (l) => computeLine(l).total_paise === cartPaise(l)), params);
  });
  it("order total = sum of line totals; all amounts whole paise and >= 0", () => {
    fc.assert(
      fc.property(cartArb, (lines) => {
        const o = computeOrder(lines);
        const sum = o.lines.reduce((s, l) => s + l.total_paise, 0);
        return (
          o.total_paise === sum &&
          o.lines.every((l) => Number.isInteger(l.total_paise) && l.total_paise >= 0 && Number.isInteger(l.tax_paise) && l.disc_paise >= 0)
        );
      }),
      params
    );
  });
  it("line order does not change the total", () => {
    fc.assert(
      fc.property(cartArb, (lines) => computeOrder(lines).total_paise === computeOrder([...lines].reverse()).total_paise),
      params
    );
  });
  it("recomputing a stored order reproduces the stored numbers", () => {
    fc.assert(
      fc.property(cartArb, (lines) => {
        const first = computeOrder(lines);
        // what the server stores: rate/tax/disc/qty as numbers, totals in rupees
        const stored = first.lines.map((l) => ({ qty: l.qty, rate: l.rate, tax: l.tax, disc: l.disc, cess: l.cess, free: l.free }));
        const again = computeOrder(JSON.parse(JSON.stringify(stored)));
        return again.total_paise === first.total_paise && toPaise(first.trx_total) === first.total_paise;
      }),
      params
    );
  });
  it("100% discount gives a zero line", () => {
    fc.assert(fc.property(lineArb, (l) => computeLine({ ...l, disc: 100 }).total_paise === 0), params);
  });
  it("more quantity never lowers a line total", () => {
    fc.assert(
      fc.property(lineArb, fc.integer({ min: 1, max: 50 }), (l, extra) => computeLine({ ...l, qty: l.qty + extra }).total_paise >= computeLine(l).total_paise),
      params
    );
  });
});
