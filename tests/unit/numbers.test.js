import { describe, it, expect } from "vitest";
import { cleanNumber, cleanNumericFields } from "../../utils/numbers.js";

describe("sync number cleaning", () => {
  it('"" / null → 0; numbers and plain numeric strings pass through', () => {
    expect([cleanNumber(""), cleanNumber("  "), cleanNumber(null), cleanNumber(80), cleanNumber(12.5), cleanNumber("12.50")]).toEqual([0, 0, 0, 80, 12.5, 12.5]);
  });
  it("strips thousands separators only in a real grouping (Western or Indian)", () => {
    expect(["1,200.00", "1,20,000", "12,345,678.9", "1,00,00,000", "-1,234"].map(cleanNumber)).toEqual([1200, 120000, 12345678.9, 10000000, -1234]);
  });
  it('a comma decimal ("12,50") or odd grouping is left for mongoose to reject, never read as 1250', () => {
    expect(["12,50", "1,2,3", "₹45", "abc"].map(cleanNumber)).toEqual(["12,50", "1,2,3", "₹45", "abc"]);
  });
  it("a missing key stays missing (partial update keeps the stored value)", () => {
    expect(cleanNumericFields({ item_code: "A", item_price2: "" }, ["item_price1", "item_price2"])).toEqual({ item_code: "A", item_price2: 0 });
  });
});
