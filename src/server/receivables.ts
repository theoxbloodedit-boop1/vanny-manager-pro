import { and, eq, gte, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { customers, sales } from "../db/schema/sales";
import { receivablePayments } from "../db/schema/receivables";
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

export async function listOpenReceivables(headers: Headers, branchId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db, client) => {
    await authorize(db, { userId, permission: "sales.view", branchId });
    const result = await client.query<{
      sale_id: string; customer_id: string; customer_name: string; branch_id: string;
      currency: "USD" | "CDF"; total_minor: string; discount_minor: string; paid_minor: string; created_at: Date;
    }>(`SELECT s.id AS sale_id, s.customer_id, c.name AS customer_name, s.branch_id, s.currency,
              s.total_minor::text, s.discount_minor::text,
              COALESCE(SUM(p.amount_minor), 0)::text AS paid_minor, s.created_at
       FROM sales s
       JOIN customers c ON c.id = s.customer_id AND c.org_id = s.org_id
       LEFT JOIN receivable_payments p ON p.sale_id = s.id AND p.org_id = s.org_id
       WHERE s.org_id = $1 AND s.branch_id = $2 AND s.status = 'completed' AND s.payment_method = 'credit'
       GROUP BY s.id, c.id
       ORDER BY s.created_at DESC`, [orgId, branchId]);
    return result.rows.flatMap((row) => {
      try {
        const dueMinor = outstandingMinor(Number(row.total_minor), Number(row.discount_minor), Number(row.paid_minor));
        return dueMinor > 0 ? [{ saleId: row.sale_id, customerId: row.customer_id, customerName: row.customer_name,
          branchId: row.branch_id, currency: row.currency, dueMinor, paidMinor: Number(row.paid_minor), createdAt: row.created_at }] : [];
      } catch {
        throw new ApiError(409, "RECEIVABLE_INTEGRITY", "Une créance présente un registre incohérent; vérification requise avant encaissement.");
      }
    });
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
