import { CURRENCY_EXPONENTS, type Currency } from "./money";

/** Parse a decimal amount without binary floating-point rounding. */
export function parseMajorAmount(value: string, currency: Currency): number | null {
  const raw = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const [whole = "0", fraction = ""] = raw.split(".");
  const exponent = CURRENCY_EXPONENTS[currency];
  if (fraction.slice(exponent).replace(/0/g, "").length > 0) return null;
  const factor = 10n ** BigInt(exponent);
  const fractionMinor = exponent === 0 ? 0n : BigInt((fraction.slice(0, exponent) + "0".repeat(exponent)).slice(0, exponent));
  const amount = BigInt(whole) * factor + fractionMinor;
  if (amount > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(amount);
}

/** Arithmetic for a single receivable, always in one currency's minor units. */
export function outstandingMinor(totalMinor: number, discountMinor: number, paidMinor: number): number {
  for (const value of [totalMinor, discountMinor, paidMinor]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Receivable values must be non-negative safe integers.");
  }
  if (discountMinor > totalMinor || paidMinor > totalMinor - discountMinor) {
    throw new RangeError("Discount or settlements exceed the receivable.");
  }
  return totalMinor - discountMinor - paidMinor;
}

export function validateSettlementAmount(amountMinor: number, dueMinor: number): boolean {
  return Number.isSafeInteger(amountMinor) && amountMinor > 0 && Number.isSafeInteger(dueMinor) && dueMinor >= 0 && amountMinor <= dueMinor;
}
