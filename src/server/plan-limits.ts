/**
 * Plan limits — number of ACTIVE activities (métiers) per plan.
 *
 *   Solo 1 · Duo 2 · Illimité sans limite (src/server/plans.ts)
 *
 * Never applied during the free trial (everything unlocked for 15 days).
 * Only NEW activities are blocked: a business above its limit keeps working
 * with what it has; the payment page simply requires a big enough plan.
 *
 * The subscription lives in the platform tables (no tenant access, RLS), so
 * it is read with the control-plane connection, keyed by the org id that the
 * caller already authorized.
 */
import { and, eq, sql } from "drizzle-orm";
import { getAuthDb } from "../auth/db";
import { activities } from "../db/schema/catalog";
import { subscriptions } from "../db/schema/platform";
import type { TenantDb } from "../db/tenant";
import { ApiError } from "./errors";
import { PLATFORM_PLANS, smallestPlanFor } from "./plans";
import { readCrmSettings, type CrmSettings } from "./platform-settings";

export interface ActivityAllowance {
  /** null = unlimited. */
  max: number | null;
  plan: string | null;
  planLabel: string | null;
  trialing: boolean;
}

export async function activityAllowance(orgId: string): Promise<ActivityAllowance> {
  let sub: { plan: string; status: string } | undefined;
  try {
    [sub] = await getAuthDb()
      .select({ plan: subscriptions.plan, status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.orgId, orgId))
      .limit(1);
  } catch {
    sub = undefined; // billing tables unavailable → never block the shop
  }
  // No subscription yet = brand-new org (its trial is created lazily).
  if (!sub || sub.status === "trialing") return { max: null, plan: sub?.plan ?? null, planLabel: null, trialing: true };
  const def = PLATFORM_PLANS[sub.plan];
  return { max: def?.maxActivities ?? null, plan: sub.plan, planLabel: def?.label ?? sub.plan, trialing: false };
}

export async function countActiveActivities(db: TenantDb): Promise<number> {
  const [r] = (await db
    .select({ n: sql<number>`count(*)::int` })
    .from(activities)
    .where(eq(activities.isActive, true))) as [{ n: number }];
  return Number(r?.n ?? 0);
}

function priceLabel(settings: CrmSettings, code: string): string {
  const minor = settings.plans[code as keyof CrmSettings["plans"]]?.amountMinor ?? 0;
  return `${new Intl.NumberFormat("fr-FR", { minimumFractionDigits: minor % 100 ? 2 : 0 }).format(minor / 100)} $/mois`;
}

/** Message shown when the limit is reached (exported for tests). */
export function limitMessage(planLabel: string, max: number, settings: CrmSettings, wanted = max + 1): string {
  const nextDef = PLATFORM_PLANS[smallestPlanFor(wanted)] ?? null;
  return (
    `Votre formule ${planLabel} permet ${max} activité${max > 1 ? "s" : ""}.` +
    (nextDef ? ` Pour en ajouter une autre, passez à la formule ${nextDef.label} (${priceLabel(settings, nextDef.code)})` : "") +
    " : Paramètres entreprise → Abonnement VANNY."
  );
}

/**
 * Throws 403 PLAN_ACTIVITY_LIMIT when one more ACTIVE activity would exceed
 * the plan. Call inside the tenant transaction, before inserting/reactivating.
 */
export async function assertCanAddActivity(db: TenantDb, orgId: string): Promise<void> {
  const allowance = await activityAllowance(orgId);
  if (allowance.max === null) return;
  const count = await countActiveActivities(db);
  if (count + 1 <= allowance.max) return;
  const { settings } = await readCrmSettings(getAuthDb()).catch(() => ({ settings: null }));
  throw new ApiError(
    403,
    "PLAN_ACTIVITY_LIMIT",
    settings
      ? limitMessage(allowance.planLabel ?? "actuelle", allowance.max, settings, count + 1)
      : `Votre formule permet ${allowance.max} activité(s). Changez de formule dans Paramètres entreprise → Abonnement VANNY.`,
  );
}

/** Same check for a known activity id being switched back on. */
export async function assertCanReactivate(db: TenantDb, orgId: string, activityId: string): Promise<void> {
  const [a] = await db
    .select({ isActive: activities.isActive })
    .from(activities)
    .where(and(eq(activities.id, activityId)))
    .limit(1);
  if (a && !a.isActive) await assertCanAddActivity(db, orgId);
}
