import { describe, expect, it } from "vitest";
import { outstandingMinor, parseMajorAmount, validateSettlementAmount } from "@/lib/receivables";

describe("multicurrency receivable arithmetic", () => {
  it("parses settlement input exactly without floating-point or currency mixing", () => {
    expect(parseMajorAmount("12.34", "USD")).toBe(1234);
    expect(parseMajorAmount("12.340", "USD")).toBe(1234);
    expect(parseMajorAmount("12.34", "CDF")).toBeNull();
    expect(parseMajorAmount("12", "CDF")).toBe(12);
    expect(parseMajorAmount("1.005", "USD")).toBeNull();
    expect(parseMajorAmount("-1", "USD")).toBeNull();
  });
  it("keeps all arithmetic scoped to one currency's minor units", () => {
    expect(outstandingMinor(10_000, 500, 2_000)).toBe(7_500);
    // CDF is a separate receivable; there is deliberately no cross-currency sum helper.
    expect(outstandingMinor(30_000, 0, 0)).toBe(30_000);
  });

  it("does not permit a settlement to exceed the positive remaining balance", () => {
    expect(validateSettlementAmount(7_500, 7_500)).toBe(true);
    expect(validateSettlementAmount(7_501, 7_500)).toBe(false);
    expect(validateSettlementAmount(1, 0)).toBe(false);
    expect(validateSettlementAmount(0, 10)).toBe(false);
  });

  it("rejects invalid or overpaid ledger totals", () => {
    expect(() => outstandingMinor(100, 101, 0)).toThrow(RangeError);
    expect(() => outstandingMinor(100, 0, 101)).toThrow(RangeError);
    expect(() => outstandingMinor(Number.MAX_SAFE_INTEGER + 1, 0, 0)).toThrow(RangeError);
  });
});
