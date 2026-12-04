import { pgTable, uuid, text, bigint, timestamp, index, unique, check, foreignKey } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { currencyEnum } from "./enums";
import { organizations } from "./org";
import { customers, sales } from "./sales";
import { cashSessions } from "./cash";
import { users } from "./auth";
import { tenantIsolationPolicy } from "./rls";

/** Append-only payment ledger for customer receivables; each row is one settlement. */
export const receivablePayments = pgTable("receivable_payments", {
  id: uuid("id").primaryKey(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  customerId: uuid("customer_id").notNull(),
  saleId: uuid("sale_id").notNull(),
  currency: currencyEnum("currency").notNull(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  paymentMethod: text("payment_method").notNull(),
  cashSessionId: uuid("cash_session_id"),
  idempotencyKey: text("idempotency_key").notNull(),
  receivedBy: text("received_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("receivable_payments_org_idempotency_uq").on(t.orgId, t.idempotencyKey),
  index("receivable_payments_sale_idx").on(t.orgId, t.saleId, t.createdAt),
  index("receivable_payments_customer_idx").on(t.orgId, t.customerId, t.createdAt),
  check("receivable_payments_amount_positive", sql`${t.amountMinor} > 0`),
  check("receivable_payments_method_check", sql`${t.paymentMethod} IN ('cash', 'card', 'transfer')`),
  check("receivable_payments_cash_method_check", sql`(${t.paymentMethod} = 'cash') = (${t.cashSessionId} IS NOT NULL)`),
  foreignKey({ columns: [t.cashSessionId, t.orgId], foreignColumns: [cashSessions.id, cashSessions.orgId], name: "receivable_payments_cash_session_org_fk" }),
  foreignKey({ columns: [t.customerId, t.orgId], foreignColumns: [customers.id, customers.orgId], name: "receivable_payments_customer_org_fk" }),
  foreignKey({ columns: [t.saleId, t.orgId], foreignColumns: [sales.id, sales.orgId], name: "receivable_payments_sale_org_fk" }),
  tenantIsolationPolicy(t.orgId),
]).enableRLS();
