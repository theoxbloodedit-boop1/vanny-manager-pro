/**
 * Static plan catalog (ADR-0019) — the source of truth for plan CODES.
 * Default prices/seats here can be overridden from the console
 * (platform_settings, see ./platform-settings.ts).
 */
export interface PlanDef {
  code: "free" | "pro" | "enterprise";
  label: string;
  /** Default price in minor units (billing currency). */
  amountMinor: number;
  /** Default seat count for the plan. */
  seats: number;
  /** Whether the plan is billable (free = no charge). */
  billable: boolean;
}

/**
 * PLATFORM_PLANS — a STATIC catalog, validated app-side and fail-closed.
 * An unknown plan code is rejected with 400, never a 500. Prices are in
 * minor units of the org's billing currency (USD by default).
 */
export const PLATFORM_PLANS: Record<string, PlanDef> = {
  free: { code: "free", label: "Gratuit", amountMinor: 0, seats: 1, billable: false },
  pro: { code: "pro", label: "Pro", amountMinor: 2500, seats: 5, billable: true },
  enterprise: {
    code: "enterprise",
    label: "Entreprise",
    amountMinor: 10000,
    seats: 20,
    billable: true,
  },
};

export function getPlanDef(code: string): PlanDef | undefined {
  return PLATFORM_PLANS[code];
}

