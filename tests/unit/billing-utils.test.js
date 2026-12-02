import { describe, it, expect } from "vitest";
import {
  amountInWords,
  finYearLabel,
  formatBillNo,
  gstinState,
  isValidGstin,
  istDateTime,
  taxSummary,
} from "../../utils/billing.js";
import { computeOrder } from "../../utils/money.js";

describe("bill number format", () => {
  it('every format: "" and "0" mean no padding; "00"/"000" pad', () => {
    const s = (bill_format) => ({ prefix: "S-", bill_format, bill_fy_separator: "/" });
    expect(formatBillNo(s(""), 7, "26-27")).toBe("S-7/26-27");
    expect(formatBillNo(s("0"), 7, "26-27")).toBe("S-7/26-27");
    expect(formatBillNo(s("00"), 7, "26-27")).toBe("S-07/26-27");
    expect(formatBillNo(s("000"), 1, "26-27")).toBe("S-001/26-27");
    expect(formatBillNo(s("000"), 999, "26-27")).toBe("S-999/26-27");
    expect(formatBillNo(s("000"), 1000, "26-27")).toBe("S-1000/26-27");
  });
  it("separator defaults to / and may be another allowed string", () => {
    expect(formatBillNo({ prefix: "B" }, 12, "26-27")).toBe("B12/26-27");
    expect(formatBillNo({ prefix: "B", bill_fy_separator: "-" }, 12, "26-27")).toBe("B12-26-27");
  });
});

describe("financial year and IST", () => {
  it("year label changes at 1 April 00:00 IST (server runs in UTC)", () => {
    expect(finYearLabel(new Date("2027-03-31T18:29:59.999Z"))).toBe("26-27"); // 31 Mar 23:59:59 IST
    expect(finYearLabel(new Date("2027-03-31T18:30:00.000Z"))).toBe("27-28"); // 1 Apr 00:00 IST
    expect(finYearLabel(new Date("2026-04-01T00:00:00Z"))).toBe("26-27");
    expect(finYearLabel(new Date("2099-06-01T00:00:00Z"))).toBe("99-00");
  });
  it("bill date and time are IST", () => {
    expect(istDateTime(new Date("2027-03-31T18:45:10Z"))).toEqual({ date: "2027-04-01", time: "00:15:10" });
  });
});

describe("GSTIN", () => {
  it("valid shape, state code and check character", () => {
    expect(isValidGstin("27AAPFU0939F1ZV")).toBe(true);
    expect(isValidGstin(" 29aagcb7383j1z4 ")).toBe(true);
    expect(isValidGstin("27AAPFU0939F1ZX")).toBe(false); // wrong check char
    expect(isValidGstin("99AAPFU0939F1ZV")).toBe(false); // unknown state
    expect(isValidGstin("27AAPFU0939F1Z")).toBe(false); // 14 chars
    expect(gstinState("27AAPFU0939F1ZV")).toEqual({ code: "27", name: "Maharashtra" });
    expect(gstinState("")).toBeNull();
  });
});

describe("tax summary on money.js lines", () => {
  // 3 lines at 18% and 1 at 5%, prices chosen to produce odd-paisa tax.
  const lines = computeOrder([
    { qty: 1, rate: 10.05, tax: 18, disc: 0 },
    { qty: 3, rate: 33.33, tax: 18, disc: 15 },
    { qty: 1.5, rate: 99.99, tax: 18, disc: 0 },
    { qty: 2, rate: 12.5, tax: 5, disc: 10 },
  ]).lines;
  const total = lines.reduce((a, l) => a + l.total_paise, 0);

  it("R same state: per rate CGST + SGST = tax, CGST takes the odd paisa; taxable + tax = total", () => {
    const s = taxSummary(lines, { gst_type: "R" });
    expect(s.kind).toBe("CGST_SGST");
    expect(s.total_paise).toBe(total);
    expect(s.taxable_paise + s.tax_paise).toBe(total);
    for (const r of s.rates) {
      expect(r.cgst_paise + r.sgst_paise).toBe(r.tax_paise);
      expect(r.cgst_paise - r.sgst_paise).toBe(r.tax_paise % 2);
    }
    expect(s.rates.map((r) => r.rate)).toEqual([5, 18]);
    expect(s.rates.some((r) => r.tax_paise % 2 === 1)).toBe(true); // the odd-paisa case is exercised
  });

  it("R inter-state: IGST = tax per rate", () => {
    const s = taxSummary(lines, { gst_type: "R", interState: true });
    expect(s.kind).toBe("IGST");
    for (const r of s.rates) expect(r.igst_paise).toBe(r.tax_paise);
    expect(s.taxable_paise + s.tax_paise).toBe(total);
  });

  it("C and N show no tax; totals identical in all three", () => {
    for (const gst_type of ["C", "N"]) {
      const s = taxSummary(lines, { gst_type });
      expect(s.rates).toEqual([]);
      expect(s.tax_paise).toBe(0);
      expect(s.total_paise).toBe(total);
    }
  });
});

describe("amount in words (Indian)", () => {
  it.each([
    [50, "Fifty Paise Only"],
    [100, "Rupees One Only"],
    [1500, "Rupees Fifteen Only"],
    [10000, "Rupees One Hundred Only"],
    [10000000, "Rupees One Lakh Only"],
    [123456789, "Rupees Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven and Eighty Nine Paise Only"],
    [0, "Rupees Zero Only"],
    [1234567800, "Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Only"],
  ])("%i paise → %s", (paise, words) => {
    expect(amountInWords(paise)).toBe(words);
  });
});
