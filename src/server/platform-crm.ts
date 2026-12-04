/**
 * SaaS CRM — service layer of the platform admin console (/platform).
 *
 * Builds on src/server/platform.ts (ADR-0019) and keeps all of its rules:
 *
 *   - Every entry point requires a verified platform-admin session
 *     (`requirePlatformAdmin`, PLATFORM_ADMIN_EMAILS allowlist, fail-closed).
 *   - Every cross-tenant read writes a `platform_access_log` row first.
 *   - Every subscription mutation writes a `billing_events` row in the SAME
 *     transaction. Payments are an append-only ledger (DB trigger).
 *
 * TENANT ACTIVITY (sales) — security boundary kept intact:
 *   The control-plane connection (`getAuthDb`) is REFUSED at connect time if
 *   its role can read business tables such as `sales` (src/auth/db.ts). We do
 *   NOT weaken that. Sales activity is read ORGANIZATION BY ORGANIZATION
 *   through `withTenantDb(orgId)` — the RLS-scoped tenant connection — and
 *   only AGGREGATES leave it (counts, totals, last sale date, daily counts).
 *   No sale row, customer or product detail is ever returned to the console.
 *
 * GRACEFUL DEGRADATION: if migration 0020 is not applied yet (42P01) or a
 * grant is missing (42501), the console keeps working and reports which
 * capability is unavailable instead of failing with a 500.
 *
 * Subscription STATUSES are informative here: they are not enforced on the
 * tenant app (audit finding F5 — separate, deliberate change).
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import * as z from "zod";
import { getAuthDb, type AuthDb } from "../auth/db";
import { withTenantDb } from "../db/tenant";
import {
  billingEvents,
  platformClientNotes,
  platformPayments,
  subscriptions,
} from "../db/schema/platform";
import { branches, organizations } from "../db/schema/org";
import { members, sessions, users } from "../db/schema/auth";
import { products } from "../db/schema/catalog";
import { toMinor, type Currency } from "../lib/money";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { isVirtualEmail } from "./phone";
import { auditAccess, getPlanDef, PLATFORM_PLANS, requirePlatformAdmin } from "./platform";

/* ------------------------------------------------------------------ *
 * Configuration
 * ------------------------------------------------------------------ */

const DAY_MS = 86_400_000;
/** Plan granted during the free trial (full features, so the client sees the value). */
export const TRIAL_PLAN = "pro";

/** Free-trial length in days — env PLATFORM_TRIAL_DAYS (1..365), default 30. */
export function trialDays(): number {
  const n = Number.parseInt(process.env.PLATFORM_TRIAL_DAYS ?? "", 10);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : 30;
}

/** IANA zone used to bucket daily series. Validated; passed as a SQL parameter. */
function reportingTimezone(): string {
  const tz = process.env.PLATFORM_TIMEZONE ?? "";
  return /^[A-Za-z]+(?:\/[A-Za-z_-]+){1,2}$/.test(tz) ? tz : "Africa/Lubumbashi"; // Katanga / Lualaba (UTC+2)
}

export const PAYMENT_METHODS = [
  "mpesa",
  "orange_money",
  "airtel_money",
  "afrimoney",
  "cash",
  "bank",
  "other",
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  mpesa: "M-Pesa",
  orange_money: "Orange Money",
  airtel_money: "Airtel Money",
  afrimoney: "Afrimoney",
  cash: "Espèces",
  bank: "Virement bancaire",
  other: "Autre",
};

export const NOTE_KINDS = ["note", "call", "whatsapp", "visit", "task"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

/* ------------------------------------------------------------------ *
 * Error helpers
 * ------------------------------------------------------------------ */

/** Postgres SQLSTATE of an error (drizzle wraps the pg error in `cause`). */
export function pgCode(e: unknown): string | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur && typeof cur === "object"; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Table missing (migration not applied) or privilege missing (grant). */
function isUnavailable(e: unknown): boolean {
  const c = pgCode(e);
  return c === "42P01" || c === "42501";
}

const CRM_TABLES_MISSING =
  "Paiements et suivi indisponibles : la migration 0020 (platform_crm) n’est pas appliquée sur la base, ou le rôle n’a pas les droits.";

function migrationRequired(): ApiError {
  return new ApiError(503, "MIGRATION_REQUIRED", CRM_TABLES_MISSING);
}

/* ------------------------------------------------------------------ *
 * Subscription helpers
 * ------------------------------------------------------------------ */

export type EffectiveStatus =
  | "trialing"
  | "trial_expired"
  | "active"
  | "renewal_due"
  | "past_due"
  | "canceled"
  | "suspended";

/** Status as the admin should read it today (an expired trial is not "trialing"). */
export function effectiveStatus(status: string, periodEnd: Date, now: Date): EffectiveStatus {
  const ended = periodEnd.getTime() < now.getTime();
  if (status === "trialing") return ended ? "trial_expired" : "trialing";
  if (status === "active") return ended ? "renewal_due" : "active";
  if (status === "past_due" || status === "canceled" || status === "suspended") return status;
  return "active";
}

/** Add calendar months (end-of-month safe: 31 Jan + 1 month → 28/29 Feb). */
export function addMonths(d: Date, months: number): Date {
  const r = new Date(d.getTime());
  const day = r.getUTCDate();
  r.setUTCDate(1);
  r.setUTCMonth(r.getUTCMonth() + months);
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
}

/** Monthly-normalized recurring amount of a subscription (minor units). */
function monthlyAmount(amountMinor: number, interval: string): number {
  return interval === "yearly" ? Math.round(amountMinor / 12) : amountMinor;
}

/**
 * Give every organization that has no subscription a free trial
 * (plan `pro`, status `trialing`, from the org's creation date for
 * PLATFORM_TRIAL_DAYS days), with its `created` ledger row. Idempotent and
 * race-safe (unique org_id + ON CONFLICT DO NOTHING). Never touches an
 * existing subscription. Returns how many were created.
 */
export async function ensureSubscriptions(db: AuthDb = getAuthDb()): Promise<number> {
  const missing = await db
    .select({ id: organizations.id, createdAt: organizations.createdAt })
    .from(organizations)
    .leftJoin(subscriptions, eq(subscriptions.orgId, organizations.id))
    .where(isNull(subscriptions.id));
  if (missing.length === 0) return 0;

  const plan = PLATFORM_PLANS[TRIAL_PLAN]!;
  const days = trialDays();
  let created = 0;
  for (const org of missing) {
    const start = org.createdAt;
    const end = new Date(start.getTime() + days * DAY_MS);
    const now = new Date();
    await db.transaction(async (tx) => {
      const id = uuidv7();
      const inserted = await tx
        .insert(subscriptions)
        .values({
          id,
          orgId: org.id,
          plan: plan.code,
          status: "trialing",
          interval: "monthly",
          seats: plan.seats,
          amountMinor: plan.amountMinor,
          currency: "USD",
          currentPeriodStart: start,
          currentPeriodEnd: end,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: subscriptions.orgId })
        .returning({ id: subscriptions.id });
      if (inserted.length === 0) return; // created concurrently — nothing to log
      await tx.insert(billingEvents).values({
        id: uuidv7(),
        subscriptionId: id,
        orgId: org.id,
        action: "created",
        operatorId: "system",
        reason: `Essai gratuit de ${days} jours (plan ${plan.label}) attribué automatiquement`,
        previousPlan: null,
        previousStatus: null,
        previousSeats: null,
        newPlan: plan.code,
        newStatus: "trialing",
        newSeats: plan.seats,
        createdAt: now,
      });
      created++;
    });
  }
  return created;
}

/* ------------------------------------------------------------------ *
 * Tenant activity (aggregates only, RLS-scoped, one org at a time)
 * ------------------------------------------------------------------ */

export interface OrgActivity {
  lastSaleAt: Date | null;
  sales30: number;
  usd30: number;
  cdf30: number;
  /** "YYYY-MM-DD" → { n: sales count, usd: USD minor, cdf: CDF minor } */
  daily: Map<string, { n: number; usd: number; cdf: number }>;
}

async function orgActivity(orgId: string, sinceDays: number): Promise<OrgActivity> {
  return withTenantDb(orgId, async (_db, client) => {
    const agg = await client.query<{
      last_sale: Date | null;
      sales30: number;
      usd30: string;
      cdf30: string;
    }>(
      `SELECT max(created_at) AS last_sale,
              count(*) FILTER (WHERE created_at >= now() - interval '30 days')::int AS sales30,
              coalesce(sum(total_minor) FILTER (WHERE created_at >= now() - interval '30 days' AND currency = 'USD'), 0)::text AS usd30,
              coalesce(sum(total_minor) FILTER (WHERE created_at >= now() - interval '30 days' AND currency = 'CDF'), 0)::text AS cdf30
         FROM sales
        WHERE org_id = $1 AND status = 'completed'`,
      [orgId],
    );
    const daily = await client.query<{ d: string; n: number; usd: string; cdf: string }>(
      `SELECT to_char(date_trunc('day', created_at AT TIME ZONE $2), 'YYYY-MM-DD') AS d,
              count(*)::int AS n,
              coalesce(sum(total_minor) FILTER (WHERE currency = 'USD'), 0)::text AS usd,
              coalesce(sum(total_minor) FILTER (WHERE currency = 'CDF'), 0)::text AS cdf
         FROM sales
        WHERE org_id = $1 AND status = 'completed'
          AND created_at >= now() - ($3::int * interval '1 day')
        GROUP BY 1`,
      [orgId, reportingTimezone(), sinceDays],
    );
    const row = agg.rows[0];
    return {
      lastSaleAt: row?.last_sale ? new Date(row.last_sale) : null,
      sales30: row?.sales30 ?? 0,
      usd30: Number(row?.usd30 ?? 0),
      cdf30: Number(row?.cdf30 ?? 0),
      daily: new Map(
        daily.rows.map((r) => [r.d, { n: r.n, usd: Number(r.usd), cdf: Number(r.cdf) }]),
      ),
    };
  });
}

/** Activity for many orgs, a few at a time (bounded tenant-pool usage). */
async function collectActivity(
  orgIds: string[],
  sinceDays: number,
): Promise<{ map: Map<string, OrgActivity>; ok: boolean }> {
  const map = new Map<string, OrgActivity>();
  let ok = true;
  const BATCH = 4;
  for (let i = 0; i < orgIds.length; i += BATCH) {
    const slice = orgIds.slice(i, i + BATCH);
    const results = await Promise.allSettled(slice.map((id) => orgActivity(id, sinceDays)));
    results.forEach((r, k) => {
      if (r.status === "fulfilled") map.set(slice[k]!, r.value);
      else {
        ok = false;
        console.error("[platform-crm] tenant activity unavailable for one org:", pgCode(r.reason) ?? "error");
      }
    });
  }
  return { map, ok };
}

/* ------------------------------------------------------------------ *
 * Client roster
 * ------------------------------------------------------------------ */

export type Health = "active" | "at_risk" | "inactive";

export interface CrmClient {
  orgId: string;
  name: string;
  slug: string;
  sector: string;
  baseCurrency: string;
  createdAt: string;
  owner: { name: string; email: string | null; phone: string | null } | null;
  memberCount: number;
  branchCount: number;
  productCount: number;
  subscription: {
    id: string;
    plan: string;
    planLabel: string;
    status: string;
    effectiveStatus: EffectiveStatus;
    interval: string;
    seats: number;
    amountMinor: number;
    currency: string;
    periodStart: string;
    periodEnd: string;
    daysLeft: number;
  } | null;
  activity: {
    lastSaleAt: string | null;
    lastSeenAt: string | null;
    lastActivityAt: string | null;
    sales30: number;
    usd30: number;
    cdf30: number;
  };
  health: Health;
  isNew: boolean;
  paidUsd: number;
  paidCdf: number;
  lastPaymentAt: string | null;
  openTasks: number;
}

export interface CrmCapabilities {
  activity: boolean;
  payments: boolean;
  notes: boolean;
  warnings: string[];
}

interface RosterBuild {
  clients: CrmClient[];
  activity: Map<string, OrgActivity>;
  capabilities: CrmCapabilities;
  payments: PaymentRow[];
  openTasks: TaskRow[];
}

export interface PaymentRow {
  id: string;
  orgId: string;
  orgName: string;
  amountMinor: number;
  currency: string;
  method: string;
  methodLabel: string;
  reference: string | null;
  months: number;
  paidAt: string;
  note: string | null;
  createdAt: string;
}

export interface TaskRow {
  id: string;
  orgId: string;
  orgName: string;
  kind: string;
  body: string;
  dueAt: string | null;
  doneAt: string | null;
  createdAt: string;
}

function healthOf(lastActivity: Date | null, createdAt: Date, now: Date): Health {
  const ref = lastActivity ?? createdAt;
  const age = now.getTime() - ref.getTime();
  if (age <= 7 * DAY_MS) return "active";
  if (age <= 30 * DAY_MS) return "at_risk";
  return "inactive";
}

function maxDate(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

async function buildRoster(db: AuthDb, activityDays: number): Promise<RosterBuild> {
  const now = new Date();
  const capabilities: CrmCapabilities = { activity: true, payments: true, notes: true, warnings: [] };

  const orgs = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      sector: organizations.businessSector,
      baseCurrency: organizations.baseCurrency,
      createdAt: organizations.createdAt,
    })
    .from(organizations)
    .orderBy(desc(organizations.createdAt));
  const ids = orgs.map((o) => o.id);
  const nameOf = new Map(orgs.map((o) => [o.id, o.name]));

  const empty: RosterBuild = { clients: [], activity: new Map(), capabilities, payments: [], openTasks: [] };
  if (ids.length === 0) return empty;

  const [memberRows, branchRows, productRows, subRows, seenRows] = await Promise.all([
    db
      .select({
        orgId: members.organizationId,
        role: members.role,
        createdAt: members.createdAt,
        name: users.name,
        email: users.email,
        phone: users.phone,
      })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(inArray(members.organizationId, ids)),
    db
      .select({ orgId: branches.orgId, c: sql<number>`count(*)::int` })
      .from(branches)
      .where(inArray(branches.orgId, ids))
      .groupBy(branches.orgId),
    db
      .select({ orgId: products.orgId, c: sql<number>`count(*)::int` })
      .from(products)
      .where(inArray(products.orgId, ids))
      .groupBy(products.orgId),
    db.select().from(subscriptions).where(inArray(subscriptions.orgId, ids)),
    db
      .select({
        orgId: members.organizationId,
        last: sql<Date | string | null>`max(${sessions.updatedAt})`,
      })
      .from(members)
      .innerJoin(sessions, eq(sessions.userId, members.userId))
      .where(inArray(members.organizationId, ids))
      .groupBy(members.organizationId),
  ]);

  // Payments + open tasks (migration 0020) — degrade gracefully.
  let payments: PaymentRow[] = [];
  try {
    const rows = await db
      .select()
      .from(platformPayments)
      .where(inArray(platformPayments.orgId, ids))
      .orderBy(desc(platformPayments.paidAt))
      .limit(1000);
    payments = rows.map((p) => toPaymentRow(p, nameOf.get(p.orgId) ?? "—"));
  } catch (e) {
    if (!isUnavailable(e)) throw e;
    capabilities.payments = false;
  }
  let openTasks: TaskRow[] = [];
  try {
    const rows = await db
      .select()
      .from(platformClientNotes)
      .where(
        and(
          inArray(platformClientNotes.orgId, ids),
          eq(platformClientNotes.kind, "task"),
          isNull(platformClientNotes.doneAt),
        ),
      )
      .orderBy(platformClientNotes.dueAt)
      .limit(500);
    openTasks = rows.map((n) => toTaskRow(n, nameOf.get(n.orgId) ?? "—"));
  } catch (e) {
    if (!isUnavailable(e)) throw e;
    capabilities.notes = false;
  }
  if (!capabilities.payments || !capabilities.notes) capabilities.warnings.push(CRM_TABLES_MISSING);

  const { map: activity, ok } = await collectActivity(ids, activityDays);
  if (!ok) {
    capabilities.activity = false;
    capabilities.warnings.push(
      "Activité des ventes partiellement indisponible (lecture par organisation impossible). Les autres données restent exactes.",
    );
  }

  const ownerOf = new Map<string, { name: string; email: string | null; phone: string | null }>();
  const memberCount = new Map<string, number>();
  for (const m of [...memberRows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    memberCount.set(m.orgId, (memberCount.get(m.orgId) ?? 0) + 1);
    if (!ownerOf.has(m.orgId) && m.role.split(",").map((r) => r.trim()).includes("owner")) {
      ownerOf.set(m.orgId, {
        name: m.name,
        email: isVirtualEmail(m.email) ? null : m.email,
        phone: m.phone,
      });
    }
  }
  const branchMap = new Map(branchRows.map((r) => [r.orgId, r.c]));
  const productMap = new Map(productRows.map((r) => [r.orgId, r.c]));
  const subMap = new Map(subRows.map((s) => [s.orgId, s]));
  const seenMap = new Map(seenRows.map((r) => [r.orgId, r.last ? new Date(r.last) : null]));
  const taskCount = new Map<string, number>();
  for (const t of openTasks) taskCount.set(t.orgId, (taskCount.get(t.orgId) ?? 0) + 1);
  const paidMap = new Map<string, { usd: number; cdf: number; last: string | null }>();
  for (const p of payments) {
    const cur = paidMap.get(p.orgId) ?? { usd: 0, cdf: 0, last: null };
    if (p.currency === "USD") cur.usd += p.amountMinor;
    else if (p.currency === "CDF") cur.cdf += p.amountMinor;
    if (!cur.last || p.paidAt > cur.last) cur.last = p.paidAt;
    paidMap.set(p.orgId, cur);
  }

  const clients: CrmClient[] = orgs.map((o) => {
    const act = activity.get(o.id);
    const lastSeen = seenMap.get(o.id) ?? null;
    const lastActivity = maxDate(act?.lastSaleAt ?? null, lastSeen);
    const s = subMap.get(o.id);
    const paid = paidMap.get(o.id);
    return {
      orgId: o.id,
      name: o.name,
      slug: o.slug,
      sector: o.sector,
      baseCurrency: o.baseCurrency,
      createdAt: o.createdAt.toISOString(),
      owner: ownerOf.get(o.id) ?? null,
      memberCount: memberCount.get(o.id) ?? 0,
      branchCount: branchMap.get(o.id) ?? 0,
      productCount: productMap.get(o.id) ?? 0,
      subscription: s
        ? {
            id: s.id,
            plan: s.plan,
            planLabel: getPlanDef(s.plan)?.label ?? s.plan,
            status: s.status,
            effectiveStatus: effectiveStatus(s.status, s.currentPeriodEnd, now),
            interval: s.interval,
            seats: s.seats,
            amountMinor: s.amountMinor,
            currency: s.currency,
            periodStart: s.currentPeriodStart.toISOString(),
            periodEnd: s.currentPeriodEnd.toISOString(),
            daysLeft: Math.ceil((s.currentPeriodEnd.getTime() - now.getTime()) / DAY_MS),
          }
        : null,
      activity: {
        lastSaleAt: act?.lastSaleAt?.toISOString() ?? null,
        lastSeenAt: lastSeen?.toISOString() ?? null,
        lastActivityAt: lastActivity?.toISOString() ?? null,
        sales30: act?.sales30 ?? 0,
        usd30: act?.usd30 ?? 0,
        cdf30: act?.cdf30 ?? 0,
      },
      // Health = real usage (sales). A login without selling is not "active".
      // Fallback to the last login only when sales are unreadable.
      health: healthOf(capabilities.activity ? (act?.lastSaleAt ?? null) : lastActivity, o.createdAt, now),
      isNew: now.getTime() - o.createdAt.getTime() <= 7 * DAY_MS,
      paidUsd: paid?.usd ?? 0,
      paidCdf: paid?.cdf ?? 0,
      lastPaymentAt: paid?.last ?? null,
      openTasks: taskCount.get(o.id) ?? 0,
    };
  });

  return { clients, activity, capabilities, payments, openTasks };
}

function toPaymentRow(p: typeof platformPayments.$inferSelect, orgName: string): PaymentRow {
  return {
    id: p.id,
    orgId: p.orgId,
    orgName,
    amountMinor: p.amountMinor,
    currency: p.currency,
    method: p.method,
    methodLabel: PAYMENT_METHOD_LABELS[p.method as PaymentMethod] ?? p.method,
    reference: p.reference,
    months: p.months,
    paidAt: p.paidAt.toISOString(),
    note: p.note,
    createdAt: p.createdAt.toISOString(),
  };
}

function toTaskRow(n: typeof platformClientNotes.$inferSelect, orgName: string): TaskRow {
  return {
    id: n.id,
    orgId: n.orgId,
    orgName,
    kind: n.kind,
    body: n.body,
    dueAt: n.dueAt?.toISOString() ?? null,
    doneAt: n.doneAt?.toISOString() ?? null,
    createdAt: n.createdAt.toISOString(),
  };
}

/* ------------------------------------------------------------------ *
 * Overview (dashboard + every list the console needs, one round-trip)
 * ------------------------------------------------------------------ */

export interface Kpi {
  value: number;
  previous: number;
  /** % change vs the previous period; null when the previous value is 0. */
  changePct: number | null;
  series: number[];
}

export interface WatchItem {
  orgId: string;
  name: string;
  level: "danger" | "warning";
  reason: string;
}

export interface CrmOverview {
  operator: { name: string; email: string };
  generatedAt: string;
  periodDays: number;
  trialDays: number;
  kpis: {
    clients: Kpi;
    activeClients: Kpi;
    sales: Kpi & { usd: number; cdf: number };
    collected: Kpi & { cdf: number };
  };
  revenue: {
    mrrUsd: number;
    trialPipelineUsd: number;
    overdueUsd: number;
    payingClients: number;
  };
  plans: Record<string, number>;
  statuses: Record<EffectiveStatus, number>;
  watchlist: WatchItem[];
  clients: CrmClient[];
  payments: PaymentRow[];
  tasks: TaskRow[];
  capabilities: CrmCapabilities;
  plansCatalog: { code: string; label: string; amountMinor: number; seats: number }[];
}

function pct(cur: number, prev: number): number | null {
  if (prev === 0) return null;
  return Math.round(((cur - prev) / prev) * 1000) / 10;
}

/** Local calendar day key in the reporting time zone. */
function dayKey(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: reportingTimezone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

const ALLOWED_PERIODS = [7, 30, 90] as const;

export async function crmOverview(headers: Headers, rawDays: unknown): Promise<CrmOverview> {
  const { operatorId, operatorEmail } = await requirePlatformAdmin(headers);
  const days = ALLOWED_PERIODS.includes(Number(rawDays) as (typeof ALLOWED_PERIODS)[number])
    ? Number(rawDays)
    : 30;
  const db = getAuthDb();
  await auditAccess(operatorId, "org_list", null, `crm overview (${days}d)`);
  await ensureSubscriptions(db);

  const { clients, activity, capabilities, payments, openTasks } = await buildRoster(db, days * 2);
  const me = await db.select({ name: users.name }).from(users).where(eq(users.id, operatorId)).limit(1);
  const now = new Date();
  const curStart = now.getTime() - days * DAY_MS;
  const prevStart = now.getTime() - 2 * days * DAY_MS;

  // Day keys of the current period, oldest → newest (for sparklines).
  const keys: string[] = [];
  for (let i = days - 1; i >= 0; i--) keys.push(dayKey(new Date(now.getTime() - i * DAY_MS)));
  const prevKeys: string[] = [];
  for (let i = 2 * days - 1; i >= days; i--) prevKeys.push(dayKey(new Date(now.getTime() - i * DAY_MS)));
  const keySet = new Set(keys);
  const prevKeySet = new Set(prevKeys);

  // Clients: cumulative total per day; change = new sign-ups vs previous period.
  const created = clients.map((c) => new Date(c.createdAt).getTime());
  const newCur = created.filter((t) => t >= curStart).length;
  const newPrev = created.filter((t) => t >= prevStart && t < curStart).length;
  const clientSeries = keys.map((_, i) => {
    const endOfDay = now.getTime() - (days - 1 - i) * DAY_MS;
    return created.filter((t) => t <= endOfDay).length;
  });

  // Sales + active clients (≥ 1 completed sale in the window).
  const salesSeries = keys.map(() => 0);
  const activeSeries = keys.map(() => 0);
  let salesCur = 0, salesPrev = 0, usdCur = 0, cdfCur = 0;
  let activeCur = 0, activePrev = 0;
  for (const act of activity.values()) {
    let anyCur = false, anyPrev = false;
    for (const [k, v] of act.daily) {
      if (keySet.has(k)) {
        const i = keys.indexOf(k);
        salesSeries[i]! += v.n;
        if (v.n > 0) activeSeries[i]! += 1;
        salesCur += v.n;
        usdCur += v.usd;
        cdfCur += v.cdf;
        if (v.n > 0) anyCur = true;
      } else if (prevKeySet.has(k)) {
        salesPrev += v.n;
        if (v.n > 0) anyPrev = true;
      }
    }
    if (anyCur) activeCur++;
    if (anyPrev) activePrev++;
  }

  // Collected payments (USD headline, CDF alongside).
  const collectedSeries = keys.map(() => 0);
  let collectedCur = 0, collectedPrev = 0, collectedCdf = 0;
  for (const p of payments) {
    const t = new Date(p.paidAt).getTime();
    if (t >= curStart) {
      if (p.currency === "USD") {
        collectedCur += p.amountMinor;
        const i = keys.indexOf(dayKey(new Date(p.paidAt)));
        if (i >= 0) collectedSeries[i]! += p.amountMinor;
      } else if (p.currency === "CDF") collectedCdf += p.amountMinor;
    } else if (t >= prevStart && p.currency === "USD") collectedPrev += p.amountMinor;
  }

  // Revenue + distributions.
  let mrrUsd = 0, trialPipelineUsd = 0, overdueUsd = 0, payingClients = 0;
  const plans: Record<string, number> = { free: 0, pro: 0, enterprise: 0 };
  const statuses: Record<EffectiveStatus, number> = {
    trialing: 0, trial_expired: 0, active: 0, renewal_due: 0, past_due: 0, canceled: 0, suspended: 0,
  };
  for (const c of clients) {
    const s = c.subscription;
    if (!s) continue;
    plans[s.plan] = (plans[s.plan] ?? 0) + 1;
    statuses[s.effectiveStatus]++;
    const monthly = s.currency === "USD" ? monthlyAmount(s.amountMinor, s.interval) : 0;
    if (s.effectiveStatus === "active" && s.amountMinor > 0) {
      mrrUsd += monthly;
      payingClients++;
    } else if (s.effectiveStatus === "trialing" || s.effectiveStatus === "trial_expired") {
      trialPipelineUsd += monthly;
    } else if (s.effectiveStatus === "renewal_due" || s.effectiveStatus === "past_due") {
      overdueUsd += monthly;
    }
  }

  // Watchlist — what needs the admin's attention, most urgent first.
  const watch: (WatchItem & { rank: number })[] = [];
  for (const c of clients) {
    const s = c.subscription;
    if (s?.effectiveStatus === "past_due")
      watch.push({ orgId: c.orgId, name: c.name, level: "danger", reason: "Paiement en retard", rank: 0 });
    else if (s?.effectiveStatus === "renewal_due")
      watch.push({ orgId: c.orgId, name: c.name, level: "danger", reason: `Échéance dépassée de ${-s.daysLeft} j`, rank: 1 });
    else if (s?.effectiveStatus === "trial_expired")
      watch.push({ orgId: c.orgId, name: c.name, level: "danger", reason: `Essai terminé depuis ${-s.daysLeft} j`, rank: 2 });
    else if (s?.effectiveStatus === "trialing" && s.daysLeft <= 7)
      watch.push({ orgId: c.orgId, name: c.name, level: "warning", reason: `Essai : ${s.daysLeft} j restant${s.daysLeft > 1 ? "s" : ""}`, rank: 3 });
    else if (capabilities.activity && c.health === "inactive" && s?.effectiveStatus !== "canceled")
      watch.push({ orgId: c.orgId, name: c.name, level: "warning", reason: "Inactif depuis plus de 30 jours", rank: 4 });
  }
  watch.sort((a, b) => a.rank - b.rank);

  return {
    operator: { name: me[0]?.name ?? operatorEmail, email: operatorEmail },
    generatedAt: now.toISOString(),
    periodDays: days,
    trialDays: trialDays(),
    kpis: {
      clients: { value: clients.length, previous: newPrev, changePct: pct(newCur, newPrev), series: clientSeries },
      activeClients: { value: activeCur, previous: activePrev, changePct: pct(activeCur, activePrev), series: activeSeries },
      sales: { value: salesCur, previous: salesPrev, changePct: pct(salesCur, salesPrev), series: salesSeries, usd: usdCur, cdf: cdfCur },
      collected: { value: collectedCur, previous: collectedPrev, changePct: pct(collectedCur, collectedPrev), series: collectedSeries, cdf: collectedCdf },
    },
    revenue: { mrrUsd, trialPipelineUsd, overdueUsd, payingClients },
    plans,
    statuses,
    watchlist: watch.map((w) => ({ orgId: w.orgId, name: w.name, level: w.level, reason: w.reason })),
    clients,
    payments,
    tasks: openTasks,
    capabilities,
    plansCatalog: Object.values(PLATFORM_PLANS).map((p) => ({
      code: p.code,
      label: p.label,
      amountMinor: p.amountMinor,
      seats: p.seats,
    })),
  };
}

/* ------------------------------------------------------------------ *
 * Client file (fiche client)
 * ------------------------------------------------------------------ */

export interface NoteRow extends TaskRow {
  operatorName: string | null;
}

export interface CrmClientDetail {
  client: CrmClient;
  timezone: string;
  members: { name: string; email: string | null; phone: string | null; role: string; since: string }[];
  branches: { id: string; name: string; isActive: boolean }[];
  payments: PaymentRow[];
  notes: NoteRow[];
  billing: { action: string; reason: string; at: string; newPlan: string | null; newStatus: string | null }[];
  salesSeries: { day: string; n: number; usd: number }[];
  capabilities: CrmCapabilities;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertOrgId(orgId: string): void {
  if (!UUID_RE.test(orgId)) throw new ApiError(404, "NOT_FOUND", "Organisation introuvable.");
}

export async function crmClientDetail(headers: Headers, orgId: string): Promise<CrmClientDetail> {
  const { operatorId } = await requirePlatformAdmin(headers);
  assertOrgId(orgId);
  const db = getAuthDb();
  const org = await db
    .select({ id: organizations.id, timezone: organizations.timezone })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!org[0]) throw new ApiError(404, "NOT_FOUND", "Organisation introuvable.");
  await auditAccess(operatorId, "org_detail", orgId, "crm client file");
  await ensureSubscriptions(db);

  const roster = await buildRoster(db, 30);
  const client = roster.clients.find((c) => c.orgId === orgId);
  if (!client) throw new ApiError(404, "NOT_FOUND", "Organisation introuvable.");

  const [memberRows, branchRows, billingRows] = await Promise.all([
    db
      .select({ name: users.name, email: users.email, phone: users.phone, role: members.role, since: members.createdAt })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(eq(members.organizationId, orgId))
      .orderBy(members.createdAt),
    db
      .select({ id: branches.id, name: branches.name, isActive: branches.isActive })
      .from(branches)
      .where(eq(branches.orgId, orgId)),
    db
      .select({
        action: billingEvents.action,
        reason: billingEvents.reason,
        at: billingEvents.createdAt,
        newPlan: billingEvents.newPlan,
        newStatus: billingEvents.newStatus,
      })
      .from(billingEvents)
      .where(eq(billingEvents.orgId, orgId))
      .orderBy(desc(billingEvents.createdAt))
      .limit(50),
  ]);

  let notes: NoteRow[] = [];
  if (roster.capabilities.notes) {
    const rows = await db
      .select({ n: platformClientNotes, operatorName: users.name })
      .from(platformClientNotes)
      .leftJoin(users, eq(users.id, platformClientNotes.operatorId))
      .where(eq(platformClientNotes.orgId, orgId))
      .orderBy(desc(platformClientNotes.createdAt))
      .limit(200);
    notes = rows.map((r) => ({ ...toTaskRow(r.n, client.name), operatorName: r.operatorName }));
  }

  const act = roster.activity.get(orgId);
  const now = new Date();
  const salesSeries: { day: string; n: number; usd: number }[] = [];
  for (let i = 29; i >= 0; i--) {
    const k = dayKey(new Date(now.getTime() - i * DAY_MS));
    const v = act?.daily.get(k);
    salesSeries.push({ day: k, n: v?.n ?? 0, usd: v?.usd ?? 0 });
  }

  return {
    client,
    timezone: org[0].timezone,
    members: memberRows.map((m) => ({
      name: m.name,
      email: isVirtualEmail(m.email) ? null : m.email,
      phone: m.phone,
      role: m.role,
      since: m.since.toISOString(),
    })),
    branches: branchRows,
    payments: roster.payments.filter((p) => p.orgId === orgId),
    notes,
    billing: billingRows.map((b) => ({ ...b, at: b.at.toISOString() })),
    salesSeries,
    capabilities: roster.capabilities,
  };
}

/* ------------------------------------------------------------------ *
 * Mutations
 * ------------------------------------------------------------------ */

const recordPaymentBody = z.object({
  amount: z.number().positive().max(1_000_000_000),
  currency: z.enum(["USD", "CDF"]),
  method: z.enum(PAYMENT_METHODS),
  reference: z.string().trim().max(120).optional(),
  months: z.number().int().min(1).max(24),
  paidAt: z.string().datetime({ offset: true }).optional(),
  note: z.string().trim().max(500).optional(),
  plan: z.enum(["free", "pro", "enterprise"]).optional(),
});

function fmtAmount(minor: number, currency: Currency): string {
  const major = currency === "USD" ? minor / 100 : minor;
  return `${major.toLocaleString("fr-FR", { minimumFractionDigits: currency === "USD" ? 2 : 0 })} ${currency}`;
}

/**
 * Record a payment received from a client and renew its subscription:
 * status → active; the period is extended by `months` from the current end
 * when the client is still paid up, otherwise from today. Payment row +
 * subscription update + ledger row are ONE transaction.
 */
export async function recordPayment(headers: Headers, orgId: string, raw: unknown) {
  const body = recordPaymentBody.parse(raw);
  const { operatorId } = await requirePlatformAdmin(headers);
  assertOrgId(orgId);
  const db = getAuthDb();
  const exists = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
  if (!exists[0]) throw new ApiError(404, "NOT_FOUND", "Organisation introuvable.");

  let amountMinor: number;
  try {
    amountMinor = toMinor(body.amount, body.currency);
  } catch {
    throw new ApiError(400, "INVALID_AMOUNT", "Montant invalide pour cette devise.");
  }
  const now = new Date();
  const paidAt = body.paidAt ? new Date(body.paidAt) : now;
  if (paidAt.getTime() > now.getTime() + DAY_MS) {
    throw new ApiError(400, "INVALID_DATE", "La date de paiement ne peut pas être dans le futur.");
  }

  await ensureSubscriptions(db);
  try {
    return await db.transaction(async (tx) => {
      const sub = (await tx.select().from(subscriptions).where(eq(subscriptions.orgId, orgId)).limit(1))[0];
      if (!sub) throw new ApiError(409, "NO_SUBSCRIPTION", "Abonnement introuvable.");
      const paidUp = sub.status === "active" && sub.currentPeriodEnd.getTime() > now.getTime();
      const newStart = paidUp ? sub.currentPeriodStart : now;
      const newEnd = addMonths(paidUp ? sub.currentPeriodEnd : now, body.months);
      const newPlan = body.plan ?? sub.plan;
      const planDef = getPlanDef(newPlan)!;
      const planChanged = newPlan !== sub.plan;
      const newSeats = planChanged ? planDef.seats : sub.seats;
      const newAmount = planChanged ? planDef.amountMinor : sub.amountMinor;

      await tx
        .update(subscriptions)
        .set({
          plan: newPlan,
          status: "active",
          seats: newSeats,
          amountMinor: newAmount,
          currentPeriodStart: newStart,
          currentPeriodEnd: newEnd,
          updatedAt: now,
        })
        .where(eq(subscriptions.id, sub.id));

      const paymentId = uuidv7();
      await tx.insert(platformPayments).values({
        id: paymentId,
        orgId,
        subscriptionId: sub.id,
        amountMinor,
        currency: body.currency,
        method: body.method,
        reference: body.reference || null,
        months: body.months,
        paidAt,
        operatorId,
        note: body.note || null,
        createdAt: now,
      });

      const ref = body.reference ? ` (réf. ${body.reference})` : "";
      await tx.insert(billingEvents).values({
        id: uuidv7(),
        subscriptionId: sub.id,
        orgId,
        action: "period_renewed",
        operatorId,
        reason:
          `Paiement reçu : ${fmtAmount(amountMinor, body.currency)} via ${PAYMENT_METHOD_LABELS[body.method]}${ref}` +
          ` — ${body.months} mois, jusqu’au ${newEnd.toISOString().slice(0, 10)}` +
          (body.note ? ` — ${body.note}` : ""),
        previousPlan: sub.plan,
        previousStatus: sub.status,
        previousSeats: sub.seats,
        newPlan,
        newStatus: "active",
        newSeats,
        createdAt: now,
      });

      return {
        paymentId,
        subscription: { plan: newPlan, status: "active", periodEnd: newEnd.toISOString() },
      };
    });
  } catch (e) {
    if (isUnavailable(e)) throw migrationRequired();
    throw e;
  }
}

const extendTrialBody = z.object({
  days: z.number().int().min(1).max(90),
  reason: z.string().trim().min(4).max(500),
});

/** Extend a free trial (trialing, including an expired trial). */
export async function extendTrial(headers: Headers, orgId: string, raw: unknown) {
  const body = extendTrialBody.parse(raw);
  const { operatorId } = await requirePlatformAdmin(headers);
  assertOrgId(orgId);
  const db = getAuthDb();
  await ensureSubscriptions(db);
  return db.transaction(async (tx) => {
    const sub = (await tx.select().from(subscriptions).where(eq(subscriptions.orgId, orgId)).limit(1))[0];
    if (!sub) throw new ApiError(404, "NOT_FOUND", "Organisation introuvable.");
    if (sub.status !== "trialing") {
      throw new ApiError(409, "NOT_IN_TRIAL", "Ce client n’est pas en période d’essai.");
    }
    const now = new Date();
    const base = sub.currentPeriodEnd.getTime() > now.getTime() ? sub.currentPeriodEnd : now;
    const newEnd = new Date(base.getTime() + body.days * DAY_MS);
    await tx
      .update(subscriptions)
      .set({ currentPeriodEnd: newEnd, updatedAt: now })
      .where(eq(subscriptions.id, sub.id));
    await tx.insert(billingEvents).values({
      id: uuidv7(),
      subscriptionId: sub.id,
      orgId,
      action: "period_renewed",
      operatorId,
      reason: `Essai prolongé de ${body.days} jours, jusqu’au ${newEnd.toISOString().slice(0, 10)} — ${body.reason}`,
      previousPlan: sub.plan,
      previousStatus: sub.status,
      previousSeats: sub.seats,
      newPlan: sub.plan,
      newStatus: sub.status,
      newSeats: sub.seats,
      createdAt: now,
    });
    return { periodEnd: newEnd.toISOString() };
  });
}

const addNoteBody = z.object({
  kind: z.enum(NOTE_KINDS),
  body: z.string().trim().min(1).max(2000),
  dueAt: z.string().datetime({ offset: true }).optional(),
});

/** Add a CRM note / call / WhatsApp / visit log, or a task (with due date). */
export async function addClientNote(headers: Headers, orgId: string, raw: unknown) {
  const body = addNoteBody.parse(raw);
  const { operatorId } = await requirePlatformAdmin(headers);
  assertOrgId(orgId);
  const db = getAuthDb();
  const exists = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
  if (!exists[0]) throw new ApiError(404, "NOT_FOUND", "Organisation introuvable.");
  if (body.kind === "task" && !body.dueAt) {
    throw new ApiError(400, "DUE_DATE_REQUIRED", "Une tâche doit avoir une date d’échéance.");
  }
  const id = uuidv7();
  try {
    await db.insert(platformClientNotes).values({
      id,
      orgId,
      operatorId,
      kind: body.kind,
      body: body.body,
      dueAt: body.dueAt ? new Date(body.dueAt) : null,
      doneAt: null,
      createdAt: new Date(),
    });
  } catch (e) {
    if (isUnavailable(e)) throw migrationRequired();
    throw e;
  }
  return { id };
}

/** Mark a task as done (idempotent: an already-done task → 404). */
export async function completeTask(headers: Headers, noteId: string) {
  await requirePlatformAdmin(headers);
  if (!UUID_RE.test(noteId)) throw new ApiError(404, "NOT_FOUND", "Tâche introuvable.");
  const db = getAuthDb();
  try {
    const done = await db
      .update(platformClientNotes)
      .set({ doneAt: new Date() })
      .where(and(eq(platformClientNotes.id, noteId), isNull(platformClientNotes.doneAt)))
      .returning({ id: platformClientNotes.id });
    if (done.length === 0) throw new ApiError(404, "NOT_FOUND", "Tâche introuvable ou déjà terminée.");
    return { id: noteId };
  } catch (e) {
    if (isUnavailable(e)) throw migrationRequired();
    throw e;
  }
}
