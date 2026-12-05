import {
  pgTable,
  uuid,
  text,
  bigint,
  integer,
  numeric,
  boolean,
  timestamp,
  date,
  index,
  foreignKey,
  uniqueIndex,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { desc } from "drizzle-orm";
import { currencyEnum, saleStatusEnum } from "./enums";
import { branches, organizations } from "./org";
import { users } from "./auth";
import { cashSessions } from "./cash";
import { products, productVariants } from "./catalog";
import { tenantIsolationPolicy } from "./rls";

/**
 * SALES — système de vente (point de vente) pour les vendeurs et autres
 * rôles de l'équipe. C'est le cœur mobile du produit :
 *
 *   - `customers`   un client avec son numéro WhatsApp + son solde crédit
 *   - `sales`       une vente (ticket) : client, vendeur, montant, paiement
 *   - `sales_items` les articles de la vente (snapshot du prix au moment T)
 *
 * Toutes les tables sont tenant-scoped (org_id) via RLS (ADR-0001).
 */

/**
 * A customer. `phone` is the WhatsApp number — the primary way to reach the
 * client and the field the user wants to capture at the point of sale.
 * `credit_minor` tracks the outstanding credit balance (ventes « à crédit »).
 */
export const customers = pgTable(
  "customers",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references((): AnyPgColumn => branches.id),
    name: text("name").notNull(),
    /** WhatsApp number (e.g. +243 978 508 099). Primary contact channel. */
    phone: text("phone"),
    note: text("note"),
    /** Outstanding credit balance in minor units (cents / sous). */
    /** Legacy undenominated balance retained for historical records only. */
    creditMinor: bigint("credit_minor", { mode: "number" }).notNull().default(0),
    creditUsdMinor: bigint("credit_usd_minor", { mode: "number" }).notNull().default(0),
    creditCdfMinor: bigint("credit_cdf_minor", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("customers_org_idx").on(t.orgId),
    index("customers_branch_idx").on(t.branchId),
    uniqueIndex("customers_org_name_uq").on(t.orgId, t.name),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();

/**
 * A sale (ticket). `payment_method` :
 *   - cash    argent comptant
 *   - card    carte / mobile money
 *   - credit  crédit client (solde ajouté au client)
 *   - transfer virement
 */
export const sales = pgTable(
  "sales",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id")
      .notNull()
      .references((): AnyPgColumn => branches.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id").references((): AnyPgColumn => customers.id, {
      onDelete: "set null",
    }),
    /** Better Auth member id of the seller who made the sale. */
    sellerMemberId: text("seller_member_id").notNull(),
    /** Snapshot of the seller name for the receipt / history. */
    sellerName: text("seller_name"),
    totalMinor: bigint("total_minor", { mode: "number" }).notNull(),
    currency: currencyEnum("currency").notNull(),
    paymentMethod: text("payment_method").notNull().default("cash"),
    status: saleStatusEnum("status").notNull().default("completed"),
    /**
     * ADR-0025 — IDEMPOTENCE. A client-supplied key (UUID) that makes a sale
     * replay-safe: re-submitting the same key returns the original sale instead
     * of creating a duplicate. This is the defense against double-counting a
     * sale when a device retries a request (offline queue flush, double tap,
     * network retry). NULL for legacy/manual sales. Unique per (org, key).
     */
    idempotencyKey: text("idempotency_key"),
    /**
     * ADR-0025 — REMISE (discount) en minor units, appliquée sur le total de
     * la vente avant encaissement. La remise est un montant négatif sur le
     * total ; elle est stockée pour l'audit mais le montant payé est
     * `totalMinor - discountMinor`. 0 = aucune remise.
     */
    discountMinor: bigint("discount_minor", { mode: "number" }).notNull().default(0),
    promotionId: uuid("promotion_id"),
    promotionName: text("promotion_name"),
    cashSessionId: uuid("cash_session_id"),
    /** 0028 — due date of a credit sale (NULL = sale date + org credit term). */
    creditDueOn: date("credit_due_on", { mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("sales_org_idx").on(t.orgId, desc(t.createdAt)),
    index("sales_branch_idx").on(t.branchId, desc(t.createdAt)),
    index("sales_customer_idx").on(t.customerId),
    /** Unique per (org, idempotencyKey) — the anti-duplicate-transaction guard. */
    uniqueIndex("sales_org_idempotency_uq").on(t.orgId, t.idempotencyKey),
    foreignKey({ columns: [t.cashSessionId, t.orgId], foreignColumns: [cashSessions.id, cashSessions.orgId], name: "sales_cash_session_org_fk" }),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();

/**
 * Sale line items. `name`/`unit_price` are snapshots so a later catalogue
 * change never rewrites history.
 */
export const salesItems = pgTable(
  "sales_items",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    saleId: uuid("sale_id")
      .notNull()
      .references((): AnyPgColumn => sales.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id),
    variantId: uuid("variant_id"),
    name: text("name").notNull(),
    qty: integer("qty").notNull(),
    unitPriceMinor: bigint("unit_price_minor", { mode: "number" }).notNull(),
    /** Nullable for legacy rows or products without a configured cost at sale time. */
    unitCostMinor: bigint("unit_cost_minor", { mode: "number" }),
    costCurrency: text("cost_currency"),
    totalMinor: bigint("total_minor", { mode: "number" }).notNull(),
    // 0022 — exact quantities for decimal/packaged sales (NULL on legacy rows).
    /** Quantity as typed, up to 3 decimals (1.235 kg). NULL = integer `qty`. */
    qtyDecimal: numeric("qty_decimal", { precision: 14, scale: 3 }),
    /** Quantity in the product's BASE unit (what left the stock). */
    qtyBase: bigint("qty_base", { mode: "number" }),
    unitLabel: text("unit_label"),
    packagingId: uuid("packaging_id"),
    /** Exact line cost (decimal qty, packaging, recipe theoretical cost). */
    lineCostMinor: bigint("line_cost_minor", { mode: "number" }),
  },
  (t) => [
    index("sales_items_sale_idx").on(t.saleId),
    foreignKey({ columns: [t.variantId, t.orgId], foreignColumns: [productVariants.id, productVariants.orgId], name: "sales_items_variant_org_fk" }),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();


/** Tenant-scoped promotions; discount is either a percent or fixed minor-unit amount. */
export const promotions = pgTable(
  "promotions",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    currency: currencyEnum("currency"),
    value: integer("value").notNull(),
    productId: uuid("product_id"),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("promotions_org_active_idx").on(t.orgId, t.isActive),
    foreignKey({ columns: [t.productId, t.orgId], foreignColumns: [products.id, products.orgId], name: "promotions_product_org_fk" }).onDelete("cascade"),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();
