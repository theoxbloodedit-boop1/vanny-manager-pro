/** Calculate a safe, display-ready obligation progress percentage. */
export function obligationProgressPercent(paidMinor: number, amountMinor: number): number {
  if (!Number.isFinite(paidMinor) || !Number.isFinite(amountMinor) || amountMinor <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((paidMinor / amountMinor) * 100)));
}

/** Savings-goal achievement; the visual bar can clamp this value at 100%. */
export function vaultGoalProgressPercent(balanceMinor: number, goalMinor: number): number {
  if (!Number.isFinite(balanceMinor) || !Number.isFinite(goalMinor) || goalMinor <= 0) return 0;
  return Math.max(0, Math.round((balanceMinor / goalMinor) * 100));
}
