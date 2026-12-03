import { describe, expect, it } from "vitest";
import { obligationProgressPercent, vaultGoalProgressPercent } from "../../src/lib/vault";

describe("obligation progress", () => {
  it("reports zero, partial and completed payments", () => {
    expect(obligationProgressPercent(0, 50_000)).toBe(0);
    expect(obligationProgressPercent(12_500, 50_000)).toBe(25);
    expect(obligationProgressPercent(50_000, 50_000)).toBe(100);
  });

  it("clamps inconsistent legacy values and handles missing/invalid amounts", () => {
    expect(obligationProgressPercent(-1, 50_000)).toBe(0);
    expect(obligationProgressPercent(60_000, 50_000)).toBe(100);
    expect(obligationProgressPercent(1, 0)).toBe(0);
    expect(obligationProgressPercent(Number.NaN, 10)).toBe(0);
  });
});

describe("vault savings goal progress", () => {
  it("calculates percentage and supports progress beyond the target", () => {
    expect(vaultGoalProgressPercent(25_000, 100_000)).toBe(25);
    expect(vaultGoalProgressPercent(125_000, 100_000)).toBe(125);
  });

  it("handles unset goals and negative or invalid balances safely", () => {
    expect(vaultGoalProgressPercent(100, 0)).toBe(0);
    expect(vaultGoalProgressPercent(-50, 100)).toBe(0);
    expect(vaultGoalProgressPercent(Number.NaN, 100)).toBe(0);
  });
});
