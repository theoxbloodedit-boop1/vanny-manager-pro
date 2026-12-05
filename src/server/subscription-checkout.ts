/**
 * Online subscription payment — the client pays its VANNY subscription by
 * mobile money / card through SasPay's HOSTED checkout (the client chooses
 * M-Pesa, Airtel, Orange… on SasPay's page; OTP steps are handled there).
 *
 * Flow
 *   1. Owner/admin opens /abonnement → `billingPage` (plans, prices, months).
 *   2. "Payer" → `startCheckout`: the AMOUNT IS COMPUTED HERE from the
 *      console prices (never sent by the browser), a row is stored, a SasPay
 *      session is created, the browser is redirected to `checkout_url`.
 *   3. Back on /abonnement?paiement=<id> (return_url) the page polls
 *      `checkoutState`, and SasPay calls our webhook. BOTH only trigger
 *      `reconcileCheckout`, which re-reads the truth from SasPay:
 *        session PAID → transaction SUCCESS → same amount → same currency.
 *      Only then is the subscription renewed — by the SAME function as a
 *      manual payment in the console (`applySubscriptionPayment`), in one
 *      transaction, under a row lock. A unique index on the provider
 *      transaction id makes a double renewal impossible.
 *   4. Anything inconsistent (amount/currency mismatch…) → status `review`:
 *      nothing is renewed, the VANNY team checks by hand.
 *
 * Fees: VANNY pays them (`fee_charge_mode: DEDUCTED`) — the client pays the
 * round price. The provider honours this field only when "allow the API to
 * choose the fee mode" is enabled on the SasPay account; the account default
 * must therefore ALSO be set to "deducted" (see docs/PAIEMENT-SASPAY.md).
 */
import { and, desc, eq, gte, inArray, lt, or, isNull } from "drizzle-orm";
import * as z from "zod";
import { getAuthDb, type AuthDb } from "../auth/db";
import { resolvePublicAppURL } from "../auth/base-url";
import { members, users } from "../db/schema/auth";
import { organizations } from "../db/schema/org";
import { subscriptionCheckouts, subscriptions } from "../db/schema/platform";
import { memberControls } from "../db/schema/team";
import { withTenantDb } from "../db/tenant";
import { uuidv7 } from "../lib/uuid";
import { syncBillingLocks } from "./access";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { isVirtualEmail } from "./phone";
import { contactEmail } from "../lib/contact";
import { PAID_PLAN_CODES, PLATFORM_PLANS, smallestPlanFor } from "./plans";
import { countActiveActivities } from "./plan-limits";
import { applySubscriptionPayment, ensureSubscriptions, ONLINE_PAYMENT_METHOD_LABELS } from "./platform-crm";
import { readCrmSettings, type CrmSettings, type PlanCode } from "./platform-settings";
import { MemoryRateLimiter } from "./rate-limit";
import { parseRoleList } from "./rbac/permissions";
import {
  createCheckoutSession,
  decimalToMinor,
  getCheckoutStatus,
  readSasPayConfig,
  SasPayError,
  verifyPayment,
  verifyWebhookSignature,
  type PayCurrency,
  type SasPayConfig,
} from "./saspay";

export const MONTH_OPTIONS = [1, 3, 6, 12] as const;
const PAYABLE_PLANS = PAID_PLAN_CODES;
const OPEN_STATUSES = ["creating", "pending"] as const;
/** A checkout older than this is no longer polled (SasPay session expires earlier). */
const OPEN_WINDOW_MS = 72 * 3_600_000;
const SESSION_TTL_MS = 2 * 3_600_000;
const REUSE_WINDOW_MS = 30 * 60_000;
const RECHECK_MIN_MS = 15_000;
export const SASPAY_OPERATOR_ID = "system:saspay";

const startLimiter = new MemoryRateLimiter(10 * 60_000, 8);

type Row = typeof subscriptionCheckouts.$inferSelect;

// ---------------------------------------------------------------------------
// Who may pay: the organisation's owner, or an ACTIVE admin.
// Deliberately not `authorize()`: paying must stay possible while the org is
// in automatic read-only (that is the whole point), which authorize refuses.
// ---------------------------------------------------------------------------

interface Payer {
  userId: string;
  orgId: string;
  email: string;
  name: string;
  orgName: string;
  orgStatus: string;
}

async function requireBillingManager(headers: Headers): Promise<Payer> {
  const { userId, orgId } = await requireActiveOrg(headers);
  const db = getAuthDb();
  const [m] = await db
    .select({ role: members.role, email: users.email, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(and(eq(members.userId, userId), eq(members.organizationId, orgId)))
    .limit(1);
  const roles = m ? parseRoleList(m.role) : [];
  const isOwner = roles.includes("owner");
  if (!m || (!isOwner && !roles.includes("admin"))) {
    throw new ApiError(403, "FORBIDDEN", "Seul le responsable de l’entreprise peut payer l’abonnement.");
  }
  if (!isOwner) {
    const status = await withTenantDb(orgId, async (tdb) => {
      const rows = await tdb
        .select({ status: memberControls.status })
        .from(memberControls)
        .innerJoin(members, eq(members.id, memberControls.memberId))
        .where(eq(members.userId, userId))
        .limit(1);
      return rows[0]?.status ?? "active";
    });
    if (status !== "active") throw new ApiError(403, "FORBIDDEN", "Votre accès est suspendu.");
  }
  const [org] = await db
    .select({ name: organizations.name, status: organizations.status })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!org) throw new ApiError(404, "NOT_FOUND", "Organisation introuvable.");
  return { userId, orgId, email: m.email, name: m.name, orgName: org.name, orgStatus: org.status };
}

// ---------------------------------------------------------------------------
// Prices — always server-side.
// ---------------------------------------------------------------------------

export interface PlanOffer {
  plan: PlanCode;
  label: string;
  /** « 1 activité », « 2 activités », « Activités illimitées ». */
  tagline: string;
  /** null = unlimited. */
  maxActivities: number | null;
  /** Too small for the business's current number of activities. */
  tooSmall: boolean;
  /** Monthly price per currency; a currency is absent when not offered. */
  monthly: Partial<Record<PayCurrency, number>>;
  current: boolean;
}

type SubRow = typeof subscriptions.$inferSelect;

/**
 * Monthly price for (plan, currency). The client's OWN negotiated price wins
 * for its current plan in the same currency (the console lets the team set a
 * custom price); otherwise the console catalogue price. CDF is never derived
 * from USD: it exists only when the team typed an FC price.
 */
export function monthlyPrice(settings: CrmSettings, sub: SubRow | undefined, plan: PlanCode, currency: PayCurrency): number {
  // Only a PAYING client has a negotiated price; a trial row merely copied the
  // catalogue price at signup (possibly an old one).
  if (sub && sub.status !== "trialing" && sub.plan === plan && sub.currency === currency && sub.amountMinor > 0) return sub.amountMinor;
  const p = settings.plans[plan];
  return currency === "USD" ? p.amountMinor : p.amountCdfMinor;
}

export function planOffers(settings: CrmSettings, sub: SubRow | undefined, activityCount = 0): PlanOffer[] {
  return PAYABLE_PLANS.map((plan) => {
    const monthly: PlanOffer["monthly"] = {};
    for (const c of ["USD", "CDF"] as const) {
      const v = monthlyPrice(settings, sub, plan, c);
      if (v > 0) monthly[c] = v;
    }
    const def = PLATFORM_PLANS[plan]!;
    return {
      plan,
      label: def.label,
      tagline: def.tagline,
      maxActivities: def.maxActivities,
      tooSmall: def.maxActivities !== null && activityCount > def.maxActivities,
      monthly,
      current: sub?.plan === plan && sub.status !== "trialing",
    };
  }).filter((o) => Object.keys(o.monthly).length > 0);
}

// ---------------------------------------------------------------------------
// Public views
// ---------------------------------------------------------------------------

export interface CheckoutView {
  id: string;
  status: "creating" | "pending" | "paid" | "expired" | "cancelled" | "failed" | "review";
  plan: string;
  planLabel: string;
  months: number;
  currency: string;
  amountMinor: number;
  createdAt: string;
  paidAt: string | null;
  checkoutUrl: string | null;
}

function view(r: Row): CheckoutView {
  return {
    id: r.id,
    status: r.status as CheckoutView["status"],
    plan: r.plan,
    planLabel: PLATFORM_PLANS[r.plan]?.label ?? r.plan,
    months: r.months,
    currency: r.currency,
    amountMinor: r.amountMinor,
    createdAt: r.createdAt.toISOString(),
    paidAt: r.paidAt?.toISOString() ?? null,
    // Only an open attempt can be resumed.
    checkoutUrl: r.status === "pending" ? r.checkoutUrl : null,
  };
}

export interface BillingPage {
  enabled: boolean;
  /** Why online payment is unavailable (shown simply to the client). */
  unavailable: null | "not_configured" | "org_sanctioned";
  sandbox: boolean;
  subscription: null | { plan: string; planLabel: string; status: string; periodEnd: string; expired: boolean; trialing: boolean };
  offers: PlanOffer[];
  /** Active activities of the business (decides the smallest plan). */
  activityCount: number;
  /** Plan to preselect. */
  suggestedPlan: PlanCode;
  months: readonly number[];
  checkouts: CheckoutView[];
  supportPhone: string;
}

export async function billingPage(headers: Headers): Promise<BillingPage> {
  const payer = await requireBillingManager(headers);
  const db = getAuthDb();
  const { settings } = await readCrmSettings(db);
  await ensureSubscriptions(db, settings);
  const cfg = readSasPayConfig();

  // Catch up on payments whose webhook was missed (cheap: open attempts only).
  if (cfg.config) await reconcileOpenCheckouts(db, cfg.config, { orgId: payer.orgId, limit: 3 });

  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.orgId, payer.orgId)).limit(1);
  const rows = await db
    .select()
    .from(subscriptionCheckouts)
    .where(eq(subscriptionCheckouts.orgId, payer.orgId))
    .orderBy(desc(subscriptionCheckouts.createdAt))
    .limit(6);
  const unavailable = !cfg.config ? "not_configured" : payer.orgStatus !== "active" ? "org_sanctioned" : null;
  const activityCount = await withTenantDb(payer.orgId, (tdb) => countActiveActivities(tdb));
  const offers = planOffers(settings, sub, activityCount);
  const fitting = smallestPlanFor(activityCount);
  const current = offers.find((o) => o.current && !o.tooSmall);
  const suggestedPlan = (current?.plan ?? offers.find((o) => o.plan === fitting)?.plan ?? offers.find((o) => !o.tooSmall)?.plan ?? fitting) as PlanCode;
  return {
    enabled: unavailable === null,
    unavailable,
    sandbox: cfg.config?.env === "sandbox",
    subscription: sub
      ? {
          plan: sub.plan,
          planLabel: PLATFORM_PLANS[sub.plan]?.label ?? sub.plan,
          status: sub.status,
          periodEnd: sub.currentPeriodEnd.toISOString(),
          expired: sub.currentPeriodEnd.getTime() <= Date.now(),
          trialing: sub.status === "trialing",
        }
      : null,
    offers,
    activityCount,
    suggestedPlan,
    months: MONTH_OPTIONS,
    checkouts: rows.map(view),
    supportPhone: settings.supportPhone,
  };
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const startBody = z.object({
  plan: z.enum(PAYABLE_PLANS),
  months: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]),
  currency: z.enum(["USD", "CDF"]),
});

function customerEmailFor(email: string): string {
  if (!isVirtualEmail(email)) return email;
  // Phone accounts have no mailbox: SasPay requires an email, so receipts go
  // to VANNY's own billing address (never to an address nobody owns).
  return process.env.SASPAY_CUSTOMER_EMAIL_FALLBACK?.trim() || contactEmail();
}

function phoneFromVirtualEmail(email: string): string | undefined {
  if (!isVirtualEmail(email)) return undefined;
  const digits = email.split("@")[0]!.replace(/\D/g, "");
  return digits ? `+${digits}` : undefined;
}

export async function startCheckout(headers: Headers, raw: unknown): Promise<{ checkoutId: string; checkoutUrl: string }> {
  const body = startBody.parse(raw);
  const payer = await requireBillingManager(headers);
  const cfg = readSasPayConfig();
  if (!cfg.config) {
    throw new ApiError(503, "PAYMENT_UNAVAILABLE", "Le paiement en ligne n’est pas encore disponible. Contactez l’équipe VANNY.");
  }
  if (payer.orgStatus !== "active") {
    throw new ApiError(403, "ORG_SANCTIONED", "Votre compte a été limité par l’équipe VANNY : contactez-la pour régler.");
  }

  const db = getAuthDb();
  const { settings } = await readCrmSettings(db);
  await ensureSubscriptions(db, settings);
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.orgId, payer.orgId)).limit(1);
  const monthly = monthlyPrice(settings, sub, body.plan, body.currency);
  if (monthly <= 0) {
    throw new ApiError(400, "CURRENCY_NOT_OFFERED", body.currency === "CDF" ? "Le paiement en francs n’est pas proposé pour ce plan." : "Prix non disponible pour ce plan.");
  }
  const maxActivities = PLATFORM_PLANS[body.plan]!.maxActivities;
  if (maxActivities !== null) {
    const count = await withTenantDb(payer.orgId, (tdb) => countActiveActivities(tdb));
    if (count > maxActivities) {
      const better = PLATFORM_PLANS[smallestPlanFor(count)]!;
      throw new ApiError(
        400,
        "PLAN_TOO_SMALL",
        `Vous avez ${count} activités : la formule ${PLATFORM_PLANS[body.plan]!.label} n’en permet que ${maxActivities}. Choisissez la formule ${better.label}.`,
      );
    }
  }
  const amountMinor = monthly * body.months;
  const now = new Date();

  // Double click / back button: resume the same open attempt instead of
  // creating a second session.
  const [existing] = await db
    .select()
    .from(subscriptionCheckouts)
    .where(
      and(
        eq(subscriptionCheckouts.orgId, payer.orgId),
        eq(subscriptionCheckouts.status, "pending"),
        eq(subscriptionCheckouts.plan, body.plan),
        eq(subscriptionCheckouts.months, body.months),
        eq(subscriptionCheckouts.currency, body.currency),
        eq(subscriptionCheckouts.amountMinor, amountMinor),
        eq(subscriptionCheckouts.providerEnv, cfg.config.env),
        gte(subscriptionCheckouts.createdAt, new Date(now.getTime() - REUSE_WINDOW_MS)),
      ),
    )
    .orderBy(desc(subscriptionCheckouts.createdAt))
    .limit(1);
  if (existing?.checkoutUrl) return { checkoutId: existing.id, checkoutUrl: existing.checkoutUrl };
  // Only NEW provider sessions count (resuming one is free).
  if (!startLimiter.hit(`org:${payer.orgId}`).ok) {
    throw new ApiError(429, "RATE_LIMITED", "Trop d’essais. Attendez quelques minutes puis réessayez.");
  }

  const id = uuidv7();
  await db.insert(subscriptionCheckouts).values({
    id,
    orgId: payer.orgId,
    subscriptionId: sub?.id ?? null,
    createdBy: payer.userId,
    plan: body.plan,
    months: body.months,
    currency: body.currency,
    amountMinor,
    providerEnv: cfg.config.env,
    status: "creating",
    createdAt: now,
    updatedAt: now,
  });

  const planLabel = PLATFORM_PLANS[body.plan]!.label;
  try {
    const session = await createCheckoutSession(cfg.config, {
      amountMinor,
      currency: body.currency,
      description: `VANNY ${planLabel} — ${body.months} mois — ${payer.orgName}`,
      country:
        body.currency === "CDF"
          ? process.env.SASPAY_COUNTRY_CDF?.trim() || "CD"
          : process.env.SASPAY_COUNTRY_USD?.trim() || "XC",
      customerEmail: customerEmailFor(payer.email),
      customerName: payer.name || payer.orgName,
      customerPhone: phoneFromVirtualEmail(payer.email),
      returnUrl: `${resolvePublicAppURL()}/abonnement?paiement=${id}`,
      metadata: { vanny_checkout_id: id, vanny_org_id: payer.orgId },
      feeChargeMode: "DEDUCTED",
      expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
    });
    if (!session?.id || !session.checkout_url || !/^https:\/\//.test(session.checkout_url)) {
      throw new SasPayError(502, "bad_response", "missing checkout_url");
    }
    await db
      .update(subscriptionCheckouts)
      .set({ status: "pending", providerSessionId: session.id, checkoutUrl: session.checkout_url, updatedAt: new Date() })
      .where(eq(subscriptionCheckouts.id, id));
    return { checkoutId: id, checkoutUrl: session.checkout_url };
  } catch (e) {
    const code = e instanceof SasPayError ? e.code : "internal";
    await db
      .update(subscriptionCheckouts)
      .set({ status: "failed", errorCode: code.slice(0, 60), updatedAt: new Date() })
      .where(eq(subscriptionCheckouts.id, id));
    console.error("[saspay] checkout creation failed:", code, e instanceof SasPayError ? `${e.status} ${e.message}` : "");
    if (code === "authentication_failed" || code === "forbidden") {
      console.error("[saspay] check SASPAY_API_KEY / SASPAY_ENV in Vercel (key invalid, wrong environment, or missing PAYIN scope).");
    }
    throw new ApiError(502, "PAYMENT_PROVIDER", "Le service de paiement ne répond pas. Réessayez dans quelques minutes.");
  }
}

// ---------------------------------------------------------------------------
// State + reconciliation
// ---------------------------------------------------------------------------

export async function checkoutState(headers: Headers, checkoutId: string): Promise<{ checkout: CheckoutView; periodEnd: string | null }> {
  const payer = await requireBillingManager(headers);
  if (!/^[0-9a-f-]{36}$/i.test(checkoutId)) throw new ApiError(404, "NOT_FOUND", "Paiement introuvable.");
  const db = getAuthDb();
  // Scoped to the caller's org: another org's id answers 404 (no oracle).
  const find = async () =>
    (
      await db
        .select()
        .from(subscriptionCheckouts)
        .where(and(eq(subscriptionCheckouts.id, checkoutId), eq(subscriptionCheckouts.orgId, payer.orgId)))
        .limit(1)
    )[0];
  let row = await find();
  if (!row) throw new ApiError(404, "NOT_FOUND", "Paiement introuvable.");
  const cfg = readSasPayConfig();
  if (cfg.config && (OPEN_STATUSES as readonly string[]).includes(row.status)) {
    await reconcileCheckout(db, cfg.config, row);
    row = (await find())!;
  }
  const [sub] = await db
    .select({ end: subscriptions.currentPeriodEnd })
    .from(subscriptions)
    .where(eq(subscriptions.orgId, payer.orgId))
    .limit(1);
  return { checkout: view(row), periodEnd: sub?.end.toISOString() ?? null };
}

async function setStatus(db: AuthDb, id: string, patch: Partial<typeof subscriptionCheckouts.$inferInsert>) {
  await db
    .update(subscriptionCheckouts)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(subscriptionCheckouts.id, id), inArray(subscriptionCheckouts.status, [...OPEN_STATUSES])));
}

export type ReconcileOutcome = "paid" | "pending" | "expired" | "cancelled" | "review" | "skipped" | "error";

/**
 * Re-read the truth from SasPay and act on it. Idempotent; safe to call from
 * the webhook, the return page and the billing page concurrently.
 */
export async function reconcileCheckout(db: AuthDb, config: SasPayConfig, row: Row): Promise<ReconcileOutcome> {
  if (!(OPEN_STATUSES as readonly string[]).includes(row.status)) return "skipped";
  if (row.providerEnv !== config.env) return "skipped"; // never mix sandbox and live
  if (!row.providerSessionId) {
    // Creation never completed (crash between insert and provider answer).
    if (Date.now() - row.createdAt.getTime() > 10 * 60_000) await setStatus(db, row.id, { status: "failed", errorCode: "no_session" });
    return "skipped";
  }
  try {
    const st = await getCheckoutStatus(config, row.providerSessionId);
    await db.update(subscriptionCheckouts).set({ lastCheckedAt: new Date() }).where(eq(subscriptionCheckouts.id, row.id));

    if (st.status === "PAID" || st.transaction_status === "SUCCESS") {
      if (!st.transaction_id) return "pending";
      const v = await verifyPayment(config, st.transaction_id);
      if (v.status === "PENDING") return "pending";
      const problem =
        v.status !== "SUCCESS"
          ? `tx_${String(v.status).toLowerCase()}`
          : v.flow_direction && v.flow_direction !== "INBOUND"
            ? "not_inbound"
            : v.currency !== row.currency
              ? "currency_mismatch"
              : decimalToMinor(v.requested_amount, row.currency as PayCurrency) !== row.amountMinor
                ? "amount_mismatch"
                : null;
      if (problem) {
        await setStatus(db, row.id, { status: "review", errorCode: problem, providerReference: v.reference ?? null });
        console.error("[saspay] payment needs manual review:", row.id, problem);
        return "review";
      }
      return await finalize(db, row, {
        transactionId: v.id || st.transaction_id,
        reference: v.reference || st.transaction_reference || null,
        netMinor: decimalToMinor(v.net_amount, row.currency as PayCurrency),
      });
    }
    if (st.status === "EXPIRED") {
      await setStatus(db, row.id, { status: "expired" });
      return "expired";
    }
    if (st.status === "CANCELLED") {
      await setStatus(db, row.id, { status: "cancelled" });
      return "cancelled";
    }
    return "pending";
  } catch (e) {
    if (e instanceof SasPayError && e.status === 404) {
      await setStatus(db, row.id, { status: "failed", errorCode: "session_not_found" });
      return "error";
    }
    console.error("[saspay] reconcile failed:", row.id, e instanceof SasPayError ? `${e.status} ${e.code}` : e);
    return "error";
  }
}

function fmt(minor: number | null, currency: string): string {
  if (minor === null) return "?";
  return currency === "USD" ? `${(minor / 100).toFixed(2)} $` : `${minor} FC`;
}

async function finalize(
  db: AuthDb,
  row: Row,
  tx: { transactionId: string; reference: string | null; netMinor: number | null },
): Promise<ReconcileOutcome> {
  const { settings } = await readCrmSettings(db);
  await ensureSubscriptions(db, settings);
  const now = new Date();
  let outcome = "skipped" as ReconcileOutcome;
  try {
    await db.transaction(async (t) => {
      const [locked] = await t.select().from(subscriptionCheckouts).where(eq(subscriptionCheckouts.id, row.id)).limit(1).for("update");
      if (!locked || !(OPEN_STATUSES as readonly string[]).includes(locked.status)) return; // someone else finished it
      const res = await applySubscriptionPayment(t, settings, {
        orgId: locked.orgId,
        amountMinor: locked.amountMinor,
        currency: locked.currency as PayCurrency,
        method: "saspay",
        methodLabel: ONLINE_PAYMENT_METHOD_LABELS.saspay!,
        reference: tx.reference,
        months: locked.months,
        paidAt: now,
        operatorId: SASPAY_OPERATOR_ID,
        note: `Paiement en ligne — net reçu ${fmt(tx.netMinor, locked.currency)} (frais SasPay à la charge de VANNY)`,
        plan: locked.plan as PlanCode,
        now,
      });
      await t
        .update(subscriptionCheckouts)
        .set({
          status: "paid",
          providerTransactionId: tx.transactionId,
          providerReference: tx.reference,
          netAmountMinor: tx.netMinor,
          platformPaymentId: res.paymentId,
          paidAt: now,
          updatedAt: now,
        })
        .where(eq(subscriptionCheckouts.id, locked.id));
      outcome = "paid";
    });
  } catch (e) {
    // Unique (provider, transaction) → this SasPay payment already renewed
    // another attempt. Never renew twice; flag for the team.
    if ((e as { code?: string; cause?: { code?: string } })?.code === "23505" || (e as { cause?: { code?: string } })?.cause?.code === "23505") {
      await setStatus(db, row.id, { status: "review", errorCode: "duplicate_transaction" });
      return "review";
    }
    throw e;
  }
  if (outcome === "paid") await syncBillingLocks(db, settings.graceDays, row.orgId);
  return outcome;
}

/** Open attempts, newest first; optional org filter. Rate-friendly. */
export async function reconcileOpenCheckouts(
  db: AuthDb,
  config: SasPayConfig,
  opts: { orgId?: string; limit: number; force?: boolean },
): Promise<Record<ReconcileOutcome, number>> {
  const now = Date.now();
  const rows = await db
    .select()
    .from(subscriptionCheckouts)
    .where(
      and(
        inArray(subscriptionCheckouts.status, [...OPEN_STATUSES]),
        eq(subscriptionCheckouts.providerEnv, config.env),
        gte(subscriptionCheckouts.createdAt, new Date(now - OPEN_WINDOW_MS)),
        ...(opts.force
          ? []
          : [or(isNull(subscriptionCheckouts.lastCheckedAt), lt(subscriptionCheckouts.lastCheckedAt, new Date(now - RECHECK_MIN_MS)))]),
        ...(opts.orgId ? [eq(subscriptionCheckouts.orgId, opts.orgId)] : []),
      ),
    )
    .orderBy(desc(subscriptionCheckouts.createdAt))
    .limit(opts.limit);
  const out: Record<ReconcileOutcome, number> = { paid: 0, pending: 0, expired: 0, cancelled: 0, review: 0, skipped: 0, error: 0 };
  for (const r of rows) out[await reconcileCheckout(db, config, r)]++;
  return out;
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

export async function handleSasPayWebhook(req: Request): Promise<{ status: number; body: Record<string, unknown> }> {
  const cfg = readSasPayConfig();
  const rawBody = await req.text();
  if (rawBody.length > 64_000) return { status: 413, body: { error: "TOO_LARGE" } };
  // SasPay checks the URL answers BEFORE creating the webhook — at that moment
  // the secret (shown only after creation) cannot be on Vercel yet, and the
  // check may be unsigned. Answer 200 but DO NOTHING: a webhook here only
  // triggers a re-check with the SasPay API, so an unverified call is useless
  // to an attacker. A call that IS signed but with a wrong secret stays a 401
  // (visible in the SasPay webhook log → the operator sees the mismatch).
  if (!cfg.config?.webhookSecret) {
    console.warn("[saspay] webhook received but SASPAY_WEBHOOK_SECRET is not set — ignored");
    return { status: 200, body: { ok: true, verified: false, ignored: true, reason: "NOT_CONFIGURED" } };
  }
  if (!req.headers.get("x-webhook-signature")) {
    return { status: 200, body: { ok: true, verified: false, ignored: true, reason: "UNSIGNED" } };
  }
  const ok = verifyWebhookSignature({
    rawBody,
    signature: req.headers.get("x-webhook-signature"),
    timestamp: req.headers.get("x-webhook-timestamp"),
    secret: cfg.config.webhookSecret,
  });
  if (!ok) return { status: 401, body: { error: "BAD_SIGNATURE" } };
  let event = "";
  try {
    const parsed = JSON.parse(rawBody) as { event?: unknown };
    event = typeof parsed.event === "string" ? parsed.event : "";
  } catch {
    return { status: 400, body: { error: "BAD_JSON" } };
  }
  // The payload is NOT trusted for money: it only tells us to look again.
  if (event.startsWith("transaction.") || event === "webhook.test") {
    const result = await reconcileOpenCheckouts(getAuthDb(), cfg.config, { limit: 10, force: true });
    return { status: 200, body: { ok: true, event, result } };
  }
  return { status: 200, body: { ok: true, event, ignored: true } };
}
