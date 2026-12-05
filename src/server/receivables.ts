import { and, desc, eq, gte, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { customers, sales } from "../db/schema/sales";
import { receivablePayments, receivableReminders } from "../db/schema/receivables";
import { organizations } from "../db/schema/org";
import { cashSessions } from "../db/schema/cash";
import { members } from "../db/schema/auth";
import { activityLog } from "../db/schema/sections";
import { uuidv7 } from "../lib/uuid";
import { outstandingMinor, validateSettlementAmount } from "../lib/receivables";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";

const paymentBody = z.object({
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  paymentMethod: z.enum(["cash", "card", "transfer"]),
  idempotencyKey: z.string().uuid(),
});

/** Record an idempotent partial settlement against one outstanding credit sale. */
export async function settleReceivable(headers: Headers, saleId: string, raw: unknown) {
  const body = paymentBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);

  return withTenantDb(orgId, async (db, client) => {
    const [member] = await db.select({ id: members.id }).from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, orgId))).limit(1);
    if (!member) throw new ApiError(403, "FORBIDDEN", "Membre introuvable.");

    // Locking the sale serializes concurrent collections and prevents overpayment.
    const locked = await client.query<{
      id: string; org_id: string; customer_id: string | null; branch_id: string;
      currency: "USD" | "CDF"; payment_method: string; status: string; total_minor: string; discount_minor: string;
    }>(`SELECT id, org_id, customer_id, branch_id, currency, payment_method, status, total_minor, discount_minor
       FROM sales WHERE id = $1 AND org_id = $2 FOR UPDATE`, [saleId, orgId]);
    const sale = locked.rows[0];
    if (!sale) throw new ApiError(404, "NOT_FOUND", "Vente introuvable.");
    // 0024 — collecting a debt is done by someone allowed in THAT branch.
    await authorize(db, { userId, permission: "sales.credit", branchId: sale.branch_id });

    const existing = await db.select({ id: receivablePayments.id, saleId: receivablePayments.saleId,
      amountMinor: receivablePayments.amountMinor, paymentMethod: receivablePayments.paymentMethod })
      .from(receivablePayments).where(and(eq(receivablePayments.orgId, orgId), eq(receivablePayments.idempotencyKey, body.idempotencyKey))).limit(1);
    if (existing[0]) {
      if (existing[0].saleId !== saleId || Number(existing[0].amountMinor) !== body.amountMinor || existing[0].paymentMethod !== body.paymentMethod) {
        throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "Cette clé de règlement a déjà été utilisée avec d’autres données.");
      }
      return { paymentId: existing[0].id, duplicate: true };
    }

    if (sale.payment_method !== "credit" || !sale.customer_id) throw new ApiError(409, "NOT_RECEIVABLE", "Cette vente n’est pas une vente à crédit client.");
    if (sale.status !== "completed") throw new ApiError(409, "INVALID_STATE", "Seules les ventes crédit terminées peuvent être réglées.");
    const [customer] = await db.select({ id: customers.id }).from(customers)
      .where(and(eq(customers.id, sale.customer_id), eq(customers.orgId, orgId))).limit(1);
    if (!customer) throw new ApiError(409, "CUSTOMER_MISSING", "La fiche client liée à cette vente n’est plus disponible.");

    const paidResult = await client.query<{ paid: string }>(
      "SELECT COALESCE(sum(amount_minor), 0)::text AS paid FROM receivable_payments WHERE org_id = $1 AND sale_id = $2",
      [orgId, saleId],
    );
    let due: number;
    try {
      due = outstandingMinor(Number(sale.total_minor), Number(sale.discount_minor), Number(paidResult.rows[0]?.paid ?? 0));
    } catch {
      throw new ApiError(409, "RECEIVABLE_INTEGRITY", "Le registre de règlements dépasse le montant initial; vérification requise.");
    }
    if (!validateSettlementAmount(body.amountMinor, due)) throw new ApiError(409, "OVERPAYMENT", `Le règlement dépasse le solde dû (${due} unités mineures).`);

    let cashSessionId: string | null = null;
    if (body.paymentMethod === "cash") {
      const [openSession] = await db.select({ id: cashSessions.id }).from(cashSessions).where(and(
        eq(cashSessions.branchId, sale.branch_id), eq(cashSessions.currency, sale.currency),
        eq(cashSessions.cashierMemberId, member.id), eq(cashSessions.status, "open"),
      )).limit(1);
      if (!openSession) throw new ApiError(409, "CASH_SESSION_REQUIRED", "Ouvrez une session de caisse dans cette devise avant d’encaisser en espèces.");
      cashSessionId = openSession.id;
    }

    const paymentId = uuidv7();
    const [inserted] = await db.insert(receivablePayments).values({
      id: paymentId, orgId, customerId: sale.customer_id, saleId, currency: sale.currency,
      amountMinor: body.amountMinor, paymentMethod: body.paymentMethod, cashSessionId,
      idempotencyKey: body.idempotencyKey, receivedBy: userId,
    }).onConflictDoNothing({ target: [receivablePayments.orgId, receivablePayments.idempotencyKey] }).returning({ id: receivablePayments.id });
    if (!inserted) {
      const [prior] = await db.select({ id: receivablePayments.id, saleId: receivablePayments.saleId,
        amountMinor: receivablePayments.amountMinor, paymentMethod: receivablePayments.paymentMethod })
        .from(receivablePayments).where(and(eq(receivablePayments.orgId, orgId), eq(receivablePayments.idempotencyKey, body.idempotencyKey))).limit(1);
      if (prior?.saleId === saleId && Number(prior.amountMinor) === body.amountMinor && prior.paymentMethod === body.paymentMethod) {
        return { paymentId: prior.id, duplicate: true };
      }
      throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "Cette clé de règlement a déjà été utilisée avec d’autres données.");
    }
    const balanceUpdate = sale.currency === "USD"
      ? await db.update(customers).set({ creditUsdMinor: sql`${customers.creditUsdMinor} - ${body.amountMinor}`, updatedAt: new Date() })
        .where(and(eq(customers.id, sale.customer_id), eq(customers.orgId, orgId), gte(customers.creditUsdMinor, body.amountMinor)))
        .returning({ id: customers.id })
      : await db.update(customers).set({ creditCdfMinor: sql`${customers.creditCdfMinor} - ${body.amountMinor}`, updatedAt: new Date() })
        .where(and(eq(customers.id, sale.customer_id), eq(customers.orgId, orgId), gte(customers.creditCdfMinor, body.amountMinor)))
        .returning({ id: customers.id });
    if (!balanceUpdate[0]) throw new ApiError(409, "RECEIVABLE_BALANCE_MISMATCH", "Le solde client et le registre des factures ne concordent pas; règlement annulé, vérification requise.");

    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Règlement de créance enregistré", detail: {
      paymentId, saleId, customerId: sale.customer_id, currency: sale.currency, amountMinor: body.amountMinor,
      paymentMethod: body.paymentMethod, idempotencyKey: body.idempotencyKey,
    } });
    return { paymentId, saleId, amountMinor: body.amountMinor, currency: sale.currency, duplicate: false };
  });
}

export interface OpenReceivable {
  saleId: string; customerId: string; customerName: string; customerPhone: string | null;
  branchId: string; currency: "USD" | "CDF"; dueMinor: number; paidMinor: number; createdAt: Date;
  /** Due date (YYYY-MM-DD): explicit, or sale date + the org's credit term. */
  dueOn: string; dueOnExplicit: boolean; saleDate: string;
  /** Today in the organization's time zone (YYYY-MM-DD). */
  today: string;
  reminderCount: number; lastReminderAt: Date | null; lastReminderChannel: string | null;
  promisedOn: string | null;
}

/** Open credit sales of a branch, most urgent first (late, then due soon). */
export async function listOpenReceivables(headers: Headers, branchId: string): Promise<OpenReceivable[]> {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db, client) => {
    await authorize(db, { userId, permission: "sales.view", branchId });
    const result = await client.query<{
      sale_id: string; customer_id: string; customer_name: string; customer_phone: string | null; branch_id: string;
      currency: "USD" | "CDF"; total_minor: string; discount_minor: string; paid_minor: string; created_at: Date;
      due_on: string; due_explicit: boolean; sale_date: string; today: string;
      reminder_count: string; last_reminder_at: Date | null; last_channel: string | null; promised_on: string | null;
    }>(`WITH org AS (
         SELECT credit_days_default AS days, COALESCE(NULLIF(timezone, ''), 'Africa/Kinshasa') AS tz FROM organizations WHERE id = $1
       )
       SELECT s.id AS sale_id, s.customer_id, c.name AS customer_name, c.phone AS customer_phone, s.branch_id, s.currency,
              s.total_minor::text, s.discount_minor::text,
              COALESCE((SELECT SUM(p.amount_minor) FROM receivable_payments p WHERE p.sale_id = s.id AND p.org_id = s.org_id), 0)::text AS paid_minor,
              s.created_at,
              COALESCE(s.credit_due_on, ((s.created_at AT TIME ZONE org.tz)::date + org.days))::text AS due_on,
              (s.credit_due_on IS NOT NULL) AS due_explicit,
              (s.created_at AT TIME ZONE org.tz)::date::text AS sale_date,
              (now() AT TIME ZONE org.tz)::date::text AS today,
              (SELECT COUNT(*) FROM receivable_reminders r WHERE r.sale_id = s.id AND r.org_id = s.org_id)::text AS reminder_count,
              last.created_at AS last_reminder_at, last.channel AS last_channel,
              (SELECT r.promised_on::text FROM receivable_reminders r WHERE r.sale_id = s.id AND r.org_id = s.org_id AND r.promised_on IS NOT NULL
                 ORDER BY r.created_at DESC LIMIT 1) AS promised_on
       FROM sales s
       CROSS JOIN org
       JOIN customers c ON c.id = s.customer_id AND c.org_id = s.org_id
       LEFT JOIN LATERAL (SELECT r.created_at, r.channel FROM receivable_reminders r WHERE r.sale_id = s.id AND r.org_id = s.org_id
                          ORDER BY r.created_at DESC LIMIT 1) last ON true
       WHERE s.org_id = $1 AND s.branch_id = $2 AND s.status = 'completed' AND s.payment_method = 'credit'
       ORDER BY due_on ASC, s.created_at ASC`, [orgId, branchId]);
    return result.rows.flatMap((row) => {
      try {
        const dueMinor = outstandingMinor(Number(row.total_minor), Number(row.discount_minor), Number(row.paid_minor));
        return dueMinor > 0 ? [{ saleId: row.sale_id, customerId: row.customer_id, customerName: row.customer_name,
          customerPhone: row.customer_phone, branchId: row.branch_id, currency: row.currency, dueMinor,
          paidMinor: Number(row.paid_minor), createdAt: row.created_at, dueOn: row.due_on, dueOnExplicit: row.due_explicit,
          saleDate: row.sale_date, today: row.today, reminderCount: Number(row.reminder_count),
          lastReminderAt: row.last_reminder_at, lastReminderChannel: row.last_channel, promisedOn: row.promised_on }] : [];
      } catch {
        throw new ApiError(409, "RECEIVABLE_INTEGRITY", "Une créance présente un registre incohérent; vérification requise avant encaissement.");
      }
    });
  });
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date invalide (AAAA-MM-JJ).");

const reminderBody = z.object({
  channel: z.enum(["whatsapp", "call", "visit", "sms", "other"]),
  note: z.string().trim().max(300).optional(),
  promisedOn: isoDate.nullable().optional(),
});

/** Load an open credit sale of this org and check the caller may follow it up. */
async function loadCreditSale(db: import("../db/tenant").TenantDb, userId: string, orgId: string, saleId: string) {
  const [sale] = await db.select({ id: sales.id, branchId: sales.branchId, customerId: sales.customerId,
    paymentMethod: sales.paymentMethod, status: sales.status })
    .from(sales).where(and(eq(sales.id, saleId), eq(sales.orgId, orgId))).limit(1);
  if (!sale || sale.paymentMethod !== "credit" || !sale.customerId) throw new ApiError(404, "NOT_FOUND", "Vente à crédit introuvable.");
  if (sale.status !== "completed") throw new ApiError(409, "SALE_NOT_OPEN", "Cette vente n’est plus active.");
  await authorize(db, { userId, permission: "sales.credit", branchId: sale.branchId });
  return { ...sale, customerId: sale.customerId };
}

/** Log a follow-up (WhatsApp, call, visit…) and, optionally, the date the customer promised to pay. */
export async function recordReceivableReminder(headers: Headers, saleId: string, raw: unknown) {
  const body = reminderBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const sale = await loadCreditSale(db, userId, orgId, saleId);
    const id = uuidv7();
    await db.insert(receivableReminders).values({
      id, orgId, saleId, customerId: sale.customerId, channel: body.channel,
      note: body.note || null, promisedOn: body.promisedOn ?? null, createdBy: userId,
    });
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Relance client enregistrée", detail: {
      saleId, customerId: sale.customerId, channel: body.channel, promisedOn: body.promisedOn ?? null,
    } });
    return { id, saleId, channel: body.channel, promisedOn: body.promisedOn ?? null };
  });
}

const dueDateBody = z.object({ dueOn: isoDate.nullable() });

/** Set (or clear → back to the default term) the due date of a credit sale. */
export async function setReceivableDueDate(headers: Headers, saleId: string, raw: unknown) {
  const body = dueDateBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const sale = await loadCreditSale(db, userId, orgId, saleId);
    await db.update(sales).set({ creditDueOn: body.dueOn, updatedAt: new Date() })
      .where(and(eq(sales.id, saleId), eq(sales.orgId, orgId)));
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Échéance de crédit modifiée", detail: {
      saleId, customerId: sale.customerId, dueOn: body.dueOn,
    } });
    return { saleId, dueOn: body.dueOn };
  });
}

/** History of follow-ups for one credit sale (newest first). */
export async function listReceivableReminders(headers: Headers, saleId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const [sale] = await db.select({ branchId: sales.branchId }).from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.orgId, orgId))).limit(1);
    if (!sale) throw new ApiError(404, "NOT_FOUND", "Vente introuvable.");
    await authorize(db, { userId, permission: "sales.view", branchId: sale.branchId });
    return db.select({ id: receivableReminders.id, channel: receivableReminders.channel, note: receivableReminders.note,
      promisedOn: receivableReminders.promisedOn, createdAt: receivableReminders.createdAt, createdBy: receivableReminders.createdBy })
      .from(receivableReminders).where(and(eq(receivableReminders.orgId, orgId), eq(receivableReminders.saleId, saleId)))
      .orderBy(desc(receivableReminders.createdAt)).limit(50);
  });
}

/** Default credit term (days) used when a credit sale has no explicit due date. */
export async function setCreditTerm(headers: Headers, raw: unknown) {
  const body = z.object({ days: z.number().int().min(1).max(365) }).parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "org.settings.manage" });
    await db.update(organizations).set({ creditDaysDefault: body.days, updatedAt: new Date() }).where(eq(organizations.id, orgId));
    return { days: body.days };
  });
}

export async function listReceivablePayments(headers: Headers, saleId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const [sale] = await db.select({ branchId: sales.branchId }).from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.orgId, orgId))).limit(1);
    if (!sale) throw new ApiError(404, "NOT_FOUND", "Vente introuvable.");
    await authorize(db, { userId, permission: "sales.view", branchId: sale.branchId });
    return db.select({ id: receivablePayments.id, currency: receivablePayments.currency,
      amountMinor: receivablePayments.amountMinor, paymentMethod: receivablePayments.paymentMethod,
      createdAt: receivablePayments.createdAt, receivedBy: receivablePayments.receivedBy })
      .from(receivablePayments).where(and(eq(receivablePayments.orgId, orgId), eq(receivablePayments.saleId, saleId)))
      .orderBy(receivablePayments.createdAt);
  });
}
export async function getCreditTerm(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  void userId; // any active member may read the term (harmless setting)
  return withTenantDb(orgId, async (db) => {
    const [row] = await db.select({ days: organizations.creditDaysDefault }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    return { days: Number(row?.days ?? 30) };
  });
}
