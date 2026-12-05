/**
 * Tenant ACCESS CONTROL driven by the SaaS platform (audit finding F5).
 *
 * Two sanction levels:
 *   - "read_only" : the client can still SEE and EXPORT its data (and close
 *                   its cash drawer) but can no longer sell, edit, invite…
 *   - "suspended" : every business operation is refused.
 *
 * Two sources:
 *   - MANUAL  : `organizations.status` set by the SaaS admin from the console
 *               ('active' | 'read_only' | 'suspended'), with an optional
 *               message to the client (`access_note`).
 *   - BILLING : automatic read-only once `organizations.billing_lock_at` has
 *               passed. That instant is derived from the subscription
 *               (period end + grace days) by `syncBillingLocks`, which the
 *               platform runs after every billing change. Recording a payment
 *               moves the period end, hence lifts the lock immediately.
 *               Billing never suspends: full suspension is always manual.
 *
 * Enforcement point: `authorize()` (src/server/rbac/authorize.ts), the single
 * authorization entry point of every tenant operation — so the check applies
 * to the web UI, the offline queue and any API client alike. The state is
 * read from the tenant's OWN organizations row (RLS-scoped), and a DB trigger
 * (migration 0021) forbids a tenant connection from changing it.
 */
import { and, eq, sql } from "drizzle-orm";
import type { AuthDb } from "../auth/db";
import type { TenantDb } from "../db/tenant";
import { organizations } from "../db/schema/org";
import { subscriptions } from "../db/schema/platform";
import { PAID_PLAN_CODES, PLATFORM_PLANS } from "./plans";
import type { Permission } from "./rbac/permissions";
import { readCrmSettings, sqlState } from "./platform-settings";
import { readSasPayConfig } from "./saspay";

const DAY_MS = 86_400_000;

export const ACCESS_LEVELS = ["active", "read_only", "suspended"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];
export type AccessSource = "manual" | "billing" | null;

export interface AccessState {
  level: AccessLevel;
  source: AccessSource;
}

/**
 * What a READ-ONLY organization may still do: look, export, and close an
 * already-open cash session (so the day can be balanced). Everything else
 * (sell, edit catalog/stock, cash in/out, invite, settings…) is refused.
 */
export const READ_ONLY_ALLOWED: ReadonlySet<Permission> = new Set<Permission>([
  "products.view",
  "inventory.view",
  "sales.view",
  "cash.view",
  "cash.close",
  "customers.view",
  "suppliers.view",
  "expenses.view",
  "reports.view",
  "reports.export",
  "audit.view",
  "vault.view",
]);

/** Effective access from the stored state (pure). */
export function resolveAccess(status: string | null | undefined, lockAt: Date | null | undefined, now: Date): AccessState {
  if (status === "suspended") return { level: "suspended", source: "manual" };
  if (status === "read_only") return { level: "read_only", source: "manual" };
  if (lockAt && now.getTime() >= lockAt.getTime()) return { level: "read_only", source: "billing" };
  return { level: "active", source: null };
}

/**
 * Instant of the automatic read-only for a subscription (pure; mirrors the
 * SQL of `syncBillingLocks`). null = never (free plan).
 */
export function lockAtFor(
  sub: { status: string; amountMinor: number; currentPeriodEnd: Date },
  graceDays: number,
): Date | null {
  if (sub.status === "suspended") return new Date(0);
  if (sub.amountMinor === 0 && sub.status !== "trialing") return null;
  if (sub.status === "canceled") return sub.currentPeriodEnd;
  return new Date(sub.currentPeriodEnd.getTime() + graceDays * DAY_MS);
}

/**
 * Recompute `organizations.billing_lock_at` from the subscriptions (all orgs,
 * or one). Idempotent; only rows whose value changes are written. Returns the
 * number of rows updated, or -1 when migration 0021 is not applied (no-op).
 */
export async function syncBillingLocks(db: AuthDb, graceDays: number, orgId?: string): Promise<number> {
  const grace = Math.max(0, Math.min(90, Math.trunc(graceDays)));
  try {
    const res = await db.execute(sql`
      UPDATE organizations AS o
         SET billing_lock_at = x.lock_at
        FROM (
          SELECT s.org_id,
                 CASE
                   WHEN s.status = 'suspended' THEN 'epoch'::timestamptz
                   WHEN s.amount_minor = 0 AND s.status <> 'trialing' THEN NULL
                   WHEN s.status = 'canceled' THEN s.current_period_end
                   ELSE s.current_period_end + make_interval(days => ${grace}::int)
                 END AS lock_at
            FROM subscriptions AS s
           ${orgId ? sql`WHERE s.org_id = ${orgId}::uuid` : sql``}
        ) AS x
       WHERE o.id = x.org_id
         AND o.billing_lock_at IS DISTINCT FROM x.lock_at`);
    return res.rowCount ?? 0;
  } catch (e) {
    if (sqlState(e) === "42703") return -1; // column missing: migration 0021 not applied
    throw e;
  }
}

/* ------------------------------------------------------------------ *
 * Enforcement (tenant side)
 * ------------------------------------------------------------------ */

/** Set once the columns are known to exist (re-probed every minute if not). */
let columnsReady = false;
let lastProbe = 0;

async function accessColumnsExist(db: TenantDb): Promise<boolean> {
  if (columnsReady) return true;
  if (Date.now() - lastProbe < 60_000) return false;
  lastProbe = Date.now();
  const r = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'organizations'
       AND column_name IN ('billing_lock_at', 'access_note')`);
  columnsReady = Number(r.rows[0]?.n ?? 0) === 2;
  return columnsReady;
}

/** Test hook: forget the cached column probe. */
export function resetAccessProbe(): void {
  columnsReady = false;
  lastProbe = 0;
}

export class OrgAccessError extends Error {
  constructor(
    readonly reason: "ORG_READ_ONLY" | "ORG_SUSPENDED",
    message: string,
  ) {
    super(message);
    this.name = "OrgAccessError";
  }
}

/**
 * Refuse the operation when the CURRENT org (RLS-scoped db) is restricted.
 * Fails OPEN only when migration 0021 is not applied yet (no state exists).
 */
export async function enforceOrgAccess(db: TenantDb, permission: Permission): Promise<void> {
  if (!(await accessColumnsExist(db))) return;
  const rows = await db
    .select({
      status: organizations.status,
      lockAt: organizations.billingLockAt,
      note: organizations.accessNote,
    })
    .from(organizations)
    .limit(1);
  const row = rows[0];
  if (!row) return; // membership already verified by the caller
  const state = resolveAccess(row.status, row.lockAt, new Date());
  if (state.level === "active") return;
  const note = row.note ? ` Message de VANNY : « ${row.note} »` : "";
  if (state.level === "suspended") {
    throw new OrgAccessError(
      "ORG_SUSPENDED",
      `Ce compte VANNY est suspendu. Contactez l’équipe VANNY pour le réactiver.${note}`,
    );
  }
  if (!READ_ONLY_ALLOWED.has(permission)) {
    throw new OrgAccessError(
      "ORG_READ_ONLY",
      state.source === "billing"
        ? "Abonnement VANNY expiré : l’application est en lecture seule. Vous pouvez consulter et exporter vos données ; réglez l’abonnement pour vendre à nouveau."
        : `Ce compte VANNY est en lecture seule. Vous pouvez consulter et exporter vos données.${note}`,
    );
  }
}

/* ------------------------------------------------------------------ *
 * Client-facing information (/api/me → banner in the tenant app)
 * ------------------------------------------------------------------ */

export interface AccessInfo {
  level: AccessLevel;
  source: AccessSource;
  /** What the banner should say; null = nothing to show. */
  banner: null | { tone: "info" | "warning" | "danger"; title: string; message: string };
  note: string | null;
  periodEnd: string | null;
  lockAt: string | null;
  plan: string | null;
  planLabel: string | null;
  amountMinor: number | null;
  currency: string | null;
  supportPhone: string;
  paymentInstructions: string;
  /** Owner/admin of a non-sanctioned org, online payment configured → show "Payer maintenant". */
  canPayOnline: boolean;
  /** Free trial in progress (managers only, else false). */
  trialing: boolean;
  /** Whole days until the end of the trial / paid period (managers only). */
  daysLeft: number | null;
}

function fmtDay(d: Date, timeZone: string | null): string {
  try {
    return new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "long", timeZone: timeZone ?? "Africa/Lubumbashi" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function fmtPrice(minor: number, currency: string): string {
  return currency === "CDF"
    ? `${new Intl.NumberFormat("fr-FR").format(minor)} FC`
    : `${new Intl.NumberFormat("fr-FR", { minimumFractionDigits: minor % 100 ? 2 : 0 }).format(minor / 100)} $`;
}

/**
 * Access state + banner for the org's members. `manager` = owner/admin
 * (sees reminders and prices); other members only see restrictions.
 * Never throws (returns null): /api/me must keep working.
 */
export async function accessInfoFor(
  db: AuthDb,
  orgId: string,
  opts: { manager: boolean; timezone: string | null },
): Promise<AccessInfo | null> {
  try {
    const [orgRow] = await db
      .select({ status: organizations.status, lockAt: organizations.billingLockAt, note: organizations.accessNote })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    if (!orgRow) return null;
    const [sub] = await db
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.orgId, orgId)))
      .limit(1);
    const { settings } = await readCrmSettings(db);
    const now = new Date();
    const state = resolveAccess(orgRow.status, orgRow.lockAt, now);
    const tz = opts.timezone;
    const trial = sub?.status === "trialing";
    const price = sub && sub.amountMinor > 0 ? `${fmtPrice(sub.amountMinor, sub.currency)} / mois` : null;
    const canPayOnline = opts.manager && orgRow.status === "active" && Boolean(readSasPayConfig().config);
    const paidPrices = PAID_PLAN_CODES.map((c) => settings.plans[c].amountMinor).filter((n) => n > 0);
    const cheapest = paidPrices.length > 0 ? Math.min(...paidPrices) : 500;
    const payNow = canPayOnline ? " Touchez « Payer maintenant »." : "";
    const payHint = opts.manager
      ? trial
        ? ` Formules à partir de ${fmtPrice(cheapest, "USD")} par mois.${payNow}`
        : price
          ? ` Abonnement ${PLATFORM_PLANS[sub!.plan]?.label ?? sub!.plan} : ${price}.${payNow}`
          : payNow
      : " Prévenez le responsable de l’entreprise.";

    let banner: AccessInfo["banner"] = null;
    if (state.level === "suspended") {
      banner = { tone: "danger", title: "Compte suspendu", message: "L’accès à VANNY est suspendu. Contactez l’équipe VANNY pour le réactiver." };
    } else if (state.level === "read_only" && state.source === "manual") {
      banner = {
        tone: "danger",
        title: "Compte en lecture seule",
        message: "Vous pouvez consulter et exporter vos données, mais plus vendre ni modifier. Contactez l’équipe VANNY.",
      };
    } else if (state.level === "read_only") {
      banner = {
        tone: "danger",
        title: trial ? "Essai gratuit terminé — lecture seule" : "Abonnement expiré — lecture seule",
        message: `Vous pouvez consulter et exporter vos données. Pour vendre à nouveau, réglez votre abonnement.${payHint}`,
      };
    } else if (sub && orgRow.lockAt && sub.currentPeriodEnd.getTime() <= now.getTime()) {
      const daysToLock = Math.max(0, Math.ceil((orgRow.lockAt.getTime() - now.getTime()) / DAY_MS));
      banner = {
        tone: "warning",
        title: trial ? "Votre essai gratuit est terminé" : "Votre abonnement a expiré",
        message:
          `Sans paiement, VANNY passera en lecture seule ${daysToLock <= 1 ? "demain" : `dans ${daysToLock} jours`} (le ${fmtDay(orgRow.lockAt, tz)}).` +
          payHint,
      };
    } else if (opts.manager && sub && orgRow.lockAt) {
      const daysLeft = Math.ceil((sub.currentPeriodEnd.getTime() - now.getTime()) / DAY_MS);
      if (daysLeft <= settings.reminderDays) {
        banner = {
          tone: "info",
          title: trial
            ? `Votre essai gratuit se termine ${daysLeft <= 1 ? "demain" : `dans ${daysLeft} jours`}`
            : `Votre abonnement arrive à échéance le ${fmtDay(sub.currentPeriodEnd, tz)}`,
          message: `Pensez à régler pour continuer sans interruption.${payHint}`,
        };
      }
    }

    return {
      level: state.level,
      source: state.source,
      banner,
      note: orgRow.note,
      periodEnd: sub?.currentPeriodEnd.toISOString() ?? null,
      lockAt: orgRow.lockAt?.toISOString() ?? null,
      plan: opts.manager ? (sub?.plan ?? null) : null,
      planLabel: opts.manager && sub ? (PLATFORM_PLANS[sub.plan]?.label ?? sub.plan) : null,
      amountMinor: opts.manager ? (sub?.amountMinor ?? null) : null,
      currency: opts.manager ? (sub?.currency ?? null) : null,
      supportPhone: settings.supportPhone,
      paymentInstructions: opts.manager ? settings.paymentInstructions : "",
      canPayOnline,
      trialing: opts.manager && sub?.status === "trialing",
      daysLeft:
        opts.manager && sub
          ? Math.max(0, Math.ceil((sub.currentPeriodEnd.getTime() - now.getTime()) / 86_400_000))
          : null,
    };
  } catch {
    return null;
  }
}
