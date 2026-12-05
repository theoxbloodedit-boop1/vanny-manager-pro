import {
  pgTable,
  uuid,
  text,
  bigint,
  integer,
  timestamp,
  index,
  uniqueIndex,
  jsonb,
} from "drizzle-orm/pg-core";
import {
  billingEventActionEnum,
  billingIntervalEnum,
  platformAccessActionEnum,
  subscriptionPlanEnum,
  subscriptionStatusEnum,
} from "./enums";
import { organizations } from "./org";

/**
 * PHASE 6.2 — PLATFORM ADMIN + BILLING (ADR-0019).
 *
 * These are PLATFORM tables, NOT tenant tables: a subscription and its
 * billing history belong to the platform, not to any one tenant. They are
 * therefore NOT RLS-scoped and NOT read through `withTenantDb()`. They are
 * reached only through the operator-gated platform service
 * (`src/server/platform.ts`), which enforces that the caller is an
 * authorized platform operator (fail-closed allowlist) and writes an
 * append-only audit row for every cross-tenant read and every mutation.
 *
 * Billing here is the ADMIN SURFACE: plan/status/seats/amount/period
 * management with a full audited ledger. Payment-provider integration
 * (Stripe/Flutterwave etc.) is a separate concern (ADR-0019 §out-of-scope)
 * and is not modeled here — `amount_minor` + `currency` record what the
 * plan costs; capture/settlement is deliberately out of scope for v1.
 */

/**
 * One subscription row per organization. Created lazily by the platform
 * service (the org's `free` plan is materialized on first admin touch, or
 * on org creation — see src/server/platform.ts). `org_id` is unique: an
 * organization has at most one active subscription record.
 */
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    plan: subscriptionPlanEnum("plan").notNull().default("free"),
    status: subscriptionStatusEnum("status").notNull().default("trialing"),
    interval: billingIntervalEnum("interval").notNull().default("monthly"),
    seats: integer("seats").notNull().default(1),
    /** Price in minor units, in the org's billing currency. 0 = free plan. */
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull().default(0),
    currency: text("currency").notNull().default("USD"),
    currentPeriodStart: timestamp("current_period_start", {
      withTimezone: true,
    }).notNull(),
    currentPeriodEnd: timestamp("current_period_end", {
      withTimezone: true,
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("subscriptions_org_uq").on(t.orgId),
    index("subscriptions_plan_idx").on(t.plan),
    index("subscriptions_status_idx").on(t.status),
  ],
);

/**
 * APPEND-ONLY billing ledger. Every billing mutation (create, plan change,
 * status change, seats/amount change, period renewal) is recorded here,
 * atomically with the `subscriptions` change. UPDATE/DELETE are forbidden at
 * the database level (trigger, same style as ADR-0014/0018). Written ONLY by
 * the platform service.
 */
export const billingEvents = pgTable(
  "billing_events",
  {
    id: uuid("id").primaryKey(),
    subscriptionId: uuid("subscription_id")
      .notNull()
      .references(() => subscriptions.id, { onDelete: "cascade" }),
    orgId: uuid("org_id").notNull(),
    action: billingEventActionEnum("action").notNull(),
    /** Operator (session user id) who performed the change. */
    operatorId: text("operator_id").notNull(),
    /** Mandatory human-readable reason, for the audit trail. */
    reason: text("reason").notNull(),
    /** Plan/status/seats BEFORE the change (for the audit diff). */
    previousPlan: text("previous_plan"),
    previousStatus: text("previous_status"),
    previousSeats: integer("previous_seats"),
    /** Plan/status/seats AFTER the change. */
    newPlan: text("new_plan"),
    newStatus: text("new_status"),
    newSeats: integer("new_seats"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("billing_events_subscription_idx").on(t.subscriptionId),
    index("billing_events_org_idx").on(t.orgId),
    index("billing_events_created_idx").on(t.createdAt),
  ],
);

/**
 * APPEND-ONLY platform-access audit ledger. The Phase-6.2 security gate:
 * a platform admin CANNOT read tenant data without an audit entry. Every
 * cross-tenant read (the org roster, or a single org's business summary)
 * writes one row here, recording WHO (operator id), WHAT (action + org),
 * and WHEN. UPDATE/DELETE forbidden at the DB level (trigger).
 */
export const platformAccessLog = pgTable(
  "platform_access_log",
  {
    id: uuid("id").primaryKey(),
    operatorId: text("operator_id").notNull(),
    action: platformAccessActionEnum("action").notNull(),
    /** The organization accessed (null only for platform-wide reads). */
    orgId: uuid("org_id"),
    /** Optional free-form detail (e.g. what was drilled into). */
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("platform_access_log_operator_idx").on(t.operatorId),
    index("platform_access_log_org_idx").on(t.orgId),
    index("platform_access_log_created_idx").on(t.createdAt),
  ],
);

export type Subscription = typeof subscriptions.$inferSelect;
export type NewSubscription = typeof subscriptions.$inferInsert;
export type BillingEvent = typeof billingEvents.$inferSelect;
export type PlatformAccessEntry = typeof platformAccessLog.$inferSelect;

/* ------------------------------------------------------------------ *
 * SaaS CRM (migration 0020)
 * ------------------------------------------------------------------ */

/**
 * APPEND-ONLY ledger of payments RECEIVED by the platform from a client
 * organization (Mobile Money, cash, bank…). Recorded manually by a platform
 * admin until a payment provider is connected. Recording a payment renews the
 * client's subscription (see recordPayment in src/server/platform-crm.ts).
 * Corrections are new rows (negative amount), never mutations (DB trigger).
 * `org_id` has no FK on purpose (same as billing_events): financial history
 * outlives the organization row.
 */
export const platformPayments = pgTable(
  "platform_payments",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    subscriptionId: uuid("subscription_id"),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    method: text("method").notNull(),
    reference: text("reference"),
    months: integer("months").notNull().default(1),
    paidAt: timestamp("paid_at", { withTimezone: true }).notNull(),
    operatorId: text("operator_id").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Migration 0021: subscription state this payment replaced (exact reversal). */
    periodEndBefore: timestamp("period_end_before", { withTimezone: true }),
    periodEndAfter: timestamp("period_end_after", { withTimezone: true }),
    statusBefore: text("status_before"),
  },
  (t) => [
    index("platform_payments_org_idx").on(t.orgId),
    index("platform_payments_paid_idx").on(t.paidAt),
  ],
);

/**
 * CRM follow-up: notes, calls, WhatsApp exchanges, visits and tasks (a task
 * has a `due_at`; it is closed by setting `done_at`). Platform-admin only.
 */
export const platformClientNotes = pgTable(
  "platform_client_notes",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    operatorId: text("operator_id").notNull(),
    kind: text("kind").notNull(),
    body: text("body").notNull(),
    dueAt: timestamp("due_at", { withTimezone: true }),
    doneAt: timestamp("done_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("platform_client_notes_org_idx").on(t.orgId),
    index("platform_client_notes_due_idx").on(t.dueAt),
  ],
);

export type PlatformPayment = typeof platformPayments.$inferSelect;
export type PlatformClientNote = typeof platformClientNotes.$inferSelect;

/**
 * Platform settings editable from the console (migration 0021): plan prices,
 * trial length, grace period, support contact. One JSON document per key.
 * Platform-only (RLS FORCE, no policy).
 */
export const platformSettings = pgTable("platform_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text("updated_by"),
});

/**
 * Migration 0026 — online subscription payment attempts (SasPay hosted
 * checkout). Platform-only (FORCE RLS, no policy). A row turns `paid` only
 * after VANNY re-verified the payment with the provider; the unique
 * (provider, provider_transaction_id) makes a double renewal impossible.
 * See src/server/subscription-checkout.ts.
 */
export const subscriptionCheckouts = pgTable(
  "subscription_checkouts",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    subscriptionId: uuid("subscription_id"),
    createdBy: text("created_by").notNull(),
    plan: text("plan").notNull(),
    months: integer("months").notNull(),
    currency: text("currency").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    provider: text("provider").notNull().default("saspay"),
    providerEnv: text("provider_env").notNull(),
    providerSessionId: text("provider_session_id"),
    checkoutUrl: text("checkout_url"),
    status: text("status").notNull().default("creating"),
    providerTransactionId: text("provider_transaction_id"),
    providerReference: text("provider_reference"),
    netAmountMinor: bigint("net_amount_minor", { mode: "number" }),
    platformPaymentId: uuid("platform_payment_id"),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("subscription_checkouts_session_uq").on(t.provider, t.providerSessionId),
    uniqueIndex("subscription_checkouts_tx_uq").on(t.provider, t.providerTransactionId),
    index("subscription_checkouts_org_idx").on(t.orgId, t.createdAt),
  ],
);
