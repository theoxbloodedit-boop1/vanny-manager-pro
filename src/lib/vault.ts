/** Calculate a safe, display-ready obligation progress percentage. */
export function obligationProgressPercent(paidMinor: number, amountMinor: number): number {
  if (!Number.isFinite(paidMinor) || !Number.isFinite(amountMinor) || amountMinor <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((paidMinor / amountMinor) * 100)));
}
