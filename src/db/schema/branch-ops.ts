import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { branches, organizations } from "./org";
import { activities, products } from "./catalog";
import { tenantIsolationPolicy } from "./rls";

/**
 * 0024 — Multi-succursales. Tenant data (org_id + RLS FORCE, migration 0024).
 */

/** Activities sold in a branch. No row for a branch = whole catalogue (pre-0024). */
export const branchActivities = pgTable(
  "branch_activities",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").notNull().references(() => branches.id, { onDelete: "cascade" }),
    activityId: uuid("activity_id").notNull().references(() => activities.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("branch_activities_uq").on(t.branchId, t.activityId),
    index("branch_activities_org_idx").on(t.orgId),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();

/** Immutable history of staff assignments (append-only trigger). */
export const branchAccessHistory = pgTable(
  "branch_access_history",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    /** No FK: the history outlives a deleted (empty) branch. */
    branchId: uuid("branch_id").notNull(),
    branchName: text("branch_name"),
    userId: text("user_id").notNull(),
    /** assigned | updated | suspended | reactivated | revoked */
    action: text("action").notNull(),
    role: text("role"),
    jobTitle: text("job_title"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    actorId: text("actor_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("branch_access_history_user_idx").on(t.orgId, t.userId, t.createdAt), tenantIsolationPolicy(t.orgId)],
).enableRLS();

/** Two-step transfer: in_transit (stock left the source) → received | cancelled. */
export const stockTransfers = pgTable(
  "stock_transfers",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    reference: text("reference").notNull(),
    fromBranchId: uuid("from_branch_id").notNull().references(() => branches.id),
    toBranchId: uuid("to_branch_id").notNull().references(() => branches.id),
    status: text("status").notNull().default("in_transit"),
    note: text("note"),
    idempotencyKey: text("idempotency_key"),
    shippedBy: text("shipped_by").notNull(),
    shippedAt: timestamp("shipped_at", { withTimezone: true }).notNull().defaultNow(),
    receivedBy: text("received_by"),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    cancelledBy: text("cancelled_by"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("stock_transfers_idem_uq").on(t.orgId, t.idempotencyKey).where(sql`${t.idempotencyKey} IS NOT NULL`),
    index("stock_transfers_org_status_idx").on(t.orgId, t.status, t.shippedAt),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();

export const stockTransferItems = pgTable(
  "stock_transfer_items",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    transferId: uuid("transfer_id").notNull().references(() => stockTransfers.id, { onDelete: "cascade" }),
    productId: uuid("product_id").notNull().references(() => products.id),
    variantId: uuid("variant_id"),
    batchId: uuid("batch_id"),
    /** Base units (same unit as stock_movements.qty_delta). */
    qty: integer("qty").notNull(),
  },
  (t) => [index("stock_transfer_items_transfer_idx").on(t.transferId), tenantIsolationPolicy(t.orgId)],
).enableRLS();
