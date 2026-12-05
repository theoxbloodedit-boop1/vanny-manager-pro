/**
 * Static plan catalog (ADR-0019) — the source of truth for plan CODES.
 * Default prices/seats here can be overridden from the console
 * (platform_settings, see ./platform-settings.ts).
 *
 * Pricing (décembre 2026) — every new business gets a 15-day free trial with
 * everything unlocked, then pays by number of ACTIVITIES (métiers: boutique,
 * bar, pharmacie… — `activities` table):
 *   Solo      1 activité    5 $/mois   (code `pro`, kept for existing rows)
 *   Duo       2 activités  10 $/mois   (code `duo`, migration 0027)
 *   Illimité  sans limite  25 $/mois   (code `enterprise`)
 * `free` stays an internal plan the team can grant by hand.
 */
export type PlanCodeLiteral = "free" | "pro" | "duo" | "enterprise";

export interface PlanDef {
  code: PlanCodeLiteral;
  label: string;
  /** One short line for clients (« 1 activité »). */
  tagline: string;
  /** Default price in minor units (billing currency). */
  amountMinor: number;
  /** Default seat count for the plan (informative, not enforced). */
  seats: number;
  /** Max ACTIVE activities; null = unlimited. Not applied during the trial. */
  maxActivities: number | null;
  /** Whether the plan is billable (free = no charge). */
  billable: boolean;
}

/**
 * PLATFORM_PLANS — a STATIC catalog, validated app-side and fail-closed.
 * An unknown plan code is rejected with 400, never a 500. Prices are in
 * minor units of the org's billing currency (USD by default).
 */
export const PLATFORM_PLANS: Record<string, PlanDef> = {
  free: { code: "free", label: "Gratuit", tagline: "1 activité", amountMinor: 0, seats: 1, maxActivities: 1, billable: false },
  pro: { code: "pro", label: "Solo", tagline: "1 activité", amountMinor: 500, seats: 5, maxActivities: 1, billable: true },
  duo: { code: "duo", label: "Duo", tagline: "2 activités", amountMinor: 1000, seats: 10, maxActivities: 2, billable: true },
  enterprise: {
    code: "enterprise",
    label: "Illimité",
    tagline: "Activités illimitées",
    amountMinor: 2500,
    seats: 50,
    maxActivities: null,
    billable: true,
  },
};

/** Paid plans offered to clients, smallest first. */
export const PAID_PLAN_CODES = ["pro", "duo", "enterprise"] as const;

export function getPlanDef(code: string): PlanDef | undefined {
  return PLATFORM_PLANS[code];
}

/** Smallest paid plan that allows `activityCount` active activities. */
export function smallestPlanFor(activityCount: number): (typeof PAID_PLAN_CODES)[number] {
  for (const code of PAID_PLAN_CODES) {
    const max = PLATFORM_PLANS[code]!.maxActivities;
    if (max === null || activityCount <= max) return code;
  }
  return "enterprise";
}

export const TRIAL_DAYS_DEFAULT = 15;
