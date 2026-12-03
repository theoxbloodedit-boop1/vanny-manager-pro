import { describe, expect, it } from "vitest";
import { obligationProgressPercent } from "../../src/lib/vault";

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
