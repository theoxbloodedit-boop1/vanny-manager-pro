import { describe, expect, it } from "vitest";
import { computeMargin, toMinor } from "@/lib/money";

describe("computeMargin — CRM profit / margin rate (ADR-0024)", () => {
  it("computes profit and margin rate from cost + price (USD)", () => {
    // cost 1.80 USD (180 minor), price 2.50 USD (250 minor)
    const cost = toMinor(1.8, "USD");
    const price = toMinor(2.5, "USD");
    const m = computeMargin(cost, price);
    expect(m.profitMinor).toBe(70); // 0.70 USD bénéfice
    // 70 / 250 * 100 = 28 %
    expect(m.marginPct).toBe(28);
  });

  it("computes margin on the SELLING price (retail convention)", () => {
    const m = computeMargin(100, 200);
    expect(m.profitMinor).toBe(100);
    expect(m.marginPct).toBe(50);
  });

  it("returns marginPct = null when cost is unknown (no fabricated margin)", () => {
    const m = computeMargin(null, 250);
    expect(m.profitMinor).toBe(0);
    expect(m.marginPct).toBeNull();
  });

  it("returns marginPct = null when price is missing or non-positive", () => {
    expect(computeMargin(100, null).marginPct).toBeNull();
    expect(computeMargin(100, 0).marginPct).toBeNull();
    expect(computeMargin(100, -5).marginPct).toBeNull();
  });

  it("handles a zero profit (price == cost) with a 0 % margin", () => {
    const m = computeMargin(150, 150);
    expect(m.profitMinor).toBe(0);
    expect(m.marginPct).toBe(0);
  });

  it("handles a loss (price < cost) with a negative margin", () => {
    const m = computeMargin(200, 150);
    expect(m.profitMinor).toBe(-50);
    expect(m.marginPct).toBe(-33.3);
  });

  it("rounds margin to one decimal (CDF, no sub-unit)", () => {
    // cost 4500 CDF, price 6000 CDF → 1500 / 6000 * 100 = 25 %
    const m = computeMargin(4500, 6000);
    expect(m.profitMinor).toBe(1500);
    expect(m.marginPct).toBe(25);
  });
});
