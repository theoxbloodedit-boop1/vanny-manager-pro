import { eq, and, gte, sql, desc, type SQL } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { members, users } from "../db/schema/auth";
import { cashSessions } from "../db/schema/cash";
import { branches } from "../db/schema/org";
import { products, productVariants, stockMovements } from "../db/schema/catalog";
import { customers, sales, salesItems, promotions } from "../db/schema/sales";
import { activityLog } from "../db/schema/sections";
import { calculatePromotionDiscount } from "./promotions";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";
import { currentQty, lockProduct } from "./inventory";

/**
 * SALES — système de vente (point de vente) pour les vendeurs et l'équipe.
 *
 * Toutes les opérations sont tenant-scoped (org_id via RLS) et contrôlées
 * par `authorize()`. Une vente :
 *   - décroît le stock (mouvement `sale`, qtyDelta négatif),
 *   - capture le numéro WhatsApp du client,
 *   - met à jour le solde crédit si le paiement est « à crédit ».
 */

const CURRENCIES = ["USD", "CDF"] as const;
const PAYMENT_METHODS = ["cash", "card", "credit", "transfer"] as const;

const saleItemBody = z.object({
  productId: z.string().uuid().optional(),
  variantId: z.string().uuid().optional(),
  name: z.string().min(1).max(200),
  qty: z.number().int().min(1).max(9999),
  unitPriceMinor: z.number().int().min(0),
});

const saleBody = z.object({
  branchId: z.string().uuid(),
  currency: z.enum(CURRENCIES),
  paymentMethod: z.enum(PAYMENT_METHODS),
  /** Client existant (optionnel). Sinon, on peut créer le client inline. */
  customerId: z.string().uuid().optional(),
  customerName: z.string().min(1).max(120).optional(),
  /** Numéro WhatsApp du client — capturé à la vente. */
  customerPhone: z.string().max(32).optional(),
  /**
   * ADR-0025 — IDEMPOTENCE. Clé client (UUID) qui rend la vente réentrante
   * sûre : une re-soumission de la même clé retourne la vente originale
   * au lieu de créer un doublon (défense contre le double-tap, la rétry
   * réseau, le flush de la queue hors-ligne).
   */
  idempotencyKey: z.string().uuid().optional(),
  /**
   * ADR-0025 — REMISE en minor units, ≤ total des lignes. Le montant payé
   * = total - remise. 0 = aucune remise.
   */
  discountMinor: z.number().int().min(0).optional(),
  promotionId: z.string().uuid().optional(),
  items: z.array(saleItemBody).min(1).max(200),
});

const customerBody = z.object({
  branchId: z.string().uuid().optional(),
  name: z.string().min(1).max(120),
  phone: z.string().max(32).optional(),
  note: z.string().max(500).optional(),
});

/** List the active org's customers (with their credit balance). */
export async function listCustomers(headers: Headers, query: URLSearchParams) {
  const { orgId } = await requireActiveOrg(headers);
  const branchId = query.get("branchId");
  return withTenantDb(orgId, (db) =>
    db
      .select({
        id: customers.id,
        branchId: customers.branchId,
        name: customers.name,
        phone: customers.phone,
        note: customers.note,
        creditMinor: customers.creditMinor,
        createdAt: customers.createdAt,
      })
      .from(customers)
      .where(branchId ? eq(customers.branchId, branchId) : undefined)
      .orderBy(customers.name),
  );
}

/** Create or update a customer (captures the WhatsApp number). */
export async function saveCustomer(headers: Headers, raw: unknown) {
  const body = customerBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);

  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "customers.manage" });
    if (body.branchId) {
      // Confirm the branch belongs to this org (RLS-scoped).
      const br = await db
        .select({ id: branches.id })
        .from(branches)
        .where(eq(branches.id, body.branchId));
      if (br.length === 0) throw new ApiError(404, "NOT_FOUND", "Succursale introuvable.");
    }
    const existing = await db
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.orgId, orgId), eq(customers.name, body.name)))
      .limit(1);
    if (existing[0]) {
      const upd: Record<string, unknown> = { updatedAt: new Date() };
      if (body.phone !== undefined) upd.phone = body.phone;
      if (body.note !== undefined) upd.note = body.note;
      if (body.branchId !== undefined) upd.branchId = body.branchId;
      await db.update(customers).set(upd).where(eq(customers.id, existing[0].id));
      return { customerId: existing[0].id, created: false };
    }
    const [created] = await db
      .insert(customers)
      .values({
        id: uuidv7(),
        orgId,
        branchId: body.branchId ?? null,
        name: body.name,
        phone: body.phone ?? null,
        note: body.note ?? null,
        creditMinor: 0,
        createdBy: userId,
      })
      .returning({ id: customers.id });
    return { customerId: created!.id, created: true };
  });
}

/**
 * Create a sale (ticket). Decreases stock, updates the customer's credit.
 *
 * ADR-0025 — fiabilité transactionnelle :
 *  - ANTIDOUBLONNAGE : si `idempotencyKey` est fournie, on retourne la vente
 *    existante au lieu de créer un doublon (le flush de la queue hors-ligne,
 *    une double pression ou une retry réseau ne peut jamais comptabiliser deux
 *    fois la même vente). L'index unique (org_id, idempotency_key) est la
 *    protection finale au niveau base.
 *  - ACTION DE STOCK : pour chaque ligne stockée, verrou advisory + vérification
 *    du stock disponible — un stock négatif est rejeté (409 INSUFFICIENT_STOCK),
 *    exactement comme pour les transferts/ajustements.
 *  - REMISE : `discountMinor` est appliquée sur le total ; le montant payé est
 *    `totalMinor - discountMinor` (toujours ≥ 0).
 */
export async function createSale(headers: Headers, raw: unknown) {
  const body = saleBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);

  if (!body.customerId && !body.customerName) {
    throw new ApiError(400, "INVALID", "Un client est nécessaire pour la vente.");
  }

  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "sales.create", branchId: body.branchId });

    // --- ANTIDOUBLONNAGE : la clé existe déjà ? → retourner la vente originale.
    if (body.idempotencyKey) {
      const existing = await db
        .select({ id: sales.id, totalMinor: sales.totalMinor, customerId: sales.customerId })
        .from(sales)
        .where(and(eq(sales.orgId, orgId), eq(sales.idempotencyKey, body.idempotencyKey)))
        .limit(1);
      if (existing.length > 0) {
        return {
          saleId: existing[0]!.id,
          totalMinor: Number(existing[0]!.totalMinor),
          customerId: existing[0]!.customerId,
          duplicate: true,
        };
      }
    }

    // Resolve the seller (member id + display name) for the receipt.
    const sellerRows = await db
      .select({ id: members.id, name: users.name })
      .from(members)
      .innerJoin(users, eq(members.userId, users.id))
      .where(and(eq(members.userId, userId), eq(members.organizationId, orgId)))
      .limit(1);
    if (sellerRows.length === 0) {
      throw new ApiError(403, "FORBIDDEN", "Vendeur non trouvé.");
    }
    const sellerMemberId = sellerRows[0]!.id;
    const sellerName = sellerRows[0]!.name;
    let cashSessionId: string | null = null;
    if (body.paymentMethod === "cash") {
      const [openSession] = await db.select({ id: cashSessions.id }).from(cashSessions).where(and(
        eq(cashSessions.branchId, body.branchId), eq(cashSessions.currency, body.currency),
        eq(cashSessions.cashierMemberId, sellerMemberId), eq(cashSessions.status, "open"),
      )).limit(1);
      cashSessionId = openSession?.id ?? null;
    }

    // Resolve or create the customer (captures the WhatsApp number).
    let customerId: string | null = body.customerId ?? null;
    if (body.customerId) {
      const rows = await db
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.id, body.customerId));
      if (rows.length === 0) {
        throw new ApiError(404, "NOT_FOUND", "Client introuvable.");
      }
      customerId = rows[0]!.id;
    } else {
      const existing = await db
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.orgId, orgId), eq(customers.name, body.customerName!)))
        .limit(1);
      if (existing[0]) {
        customerId = existing[0].id;
        // Update the WhatsApp number if provided at the sale.
        if (body.customerPhone) {
          await db
            .update(customers)
            .set({ phone: body.customerPhone, updatedAt: new Date() })
            .where(eq(customers.id, customerId));
        }
      } else {
        const [created] = await db
          .insert(customers)
          .values({
            id: uuidv7(),
            orgId,
            branchId: body.branchId,
            name: body.customerName!,
            phone: body.customerPhone ?? null,
            creditMinor: 0,
            createdBy: userId,
          })
          .returning({ id: customers.id });
        customerId = created!.id;
      }
    }

    // Total + line items.
    const lineTotals = body.items.map((it) => it.qty * it.unitPriceMinor);
    const totalMinor = lineTotals.reduce((a, b) => a + b, 0);

    // --- REMISE : ne peut jamais dépasser le total (le montant payé reste ≥ 0).
    let promotionId: string | null = null;
    let promotionName: string | null = null;
    let discountMinor = body.discountMinor ?? 0;
    if (body.promotionId) {
      const now = new Date();
      const [promo] = await db.select().from(promotions).where(and(
        eq(promotions.id, body.promotionId), eq(promotions.orgId, orgId), eq(promotions.isActive, true),
        sql`(${promotions.startsAt} IS NULL OR ${promotions.startsAt} <= ${now})`,
        sql`(${promotions.endsAt} IS NULL OR ${promotions.endsAt} >= ${now})`,
      )).limit(1);
      if (!promo) throw new ApiError(400, "PROMOTION_INVALID", "Cette promotion n’est plus valide.");
      const applied = calculatePromotionDiscount(promo, body.currency, body.items);
      promotionId = applied.id;
      promotionName = applied.name;
      discountMinor = applied.discountMinor;
    }
    if (discountMinor > totalMinor) {
      throw new ApiError(400, "INVALID_DISCOUNT", "La remise ne peut pas dépasser le total de la vente.");
    }

    // --- ACTION DE STOCK : verrou advisory + vérification pour chaque ligne.
    // Empêche un stock négatif en cas de ventes concurrentes (Scénario 4).
    const stockedLines = body.items.filter((it) => it.productId);
    const seenProducts = new Set<string>();
    for (const it of stockedLines) {
      if (seenProducts.has(it.productId!)) continue;
      seenProducts.add(it.productId!);
      // Vérifie que le produit existe et n'est pas un service (pas de stock).
      const [prod] = await db
        .select({ kind: products.kind })
        .from(products)
        .where(and(eq(products.id, it.productId!), eq(products.orgId, orgId)))
        .limit(1);
      if (!prod) throw new ApiError(404, "NOT_FOUND", "Produit introuvable.");
      if (prod.kind === "service") {
        throw new ApiError(409, "SERVICE_NO_STOCK", "Les services ne touchent pas le stock.");
      }
      await lockProduct(db, orgId, it.productId!);
      const available = await currentQty(db, orgId, body.branchId, it.productId!);
      // Somme des quantités demandées pour ce produit dans la vente.
      const requested = stockedLines
        .filter((l) => l.productId === it.productId)
        .reduce((a, l) => a + l.qty, 0);
      if (available < requested) {
        throw new ApiError(
          409,
          "INSUFFICIENT_STOCK",
          `Stock insuffisant : ${available} en stock, ${requested} demandés.`,
        );
      }
    }

    for (const item of body.items) {
      if (item.variantId) {
        if (!item.productId) throw new ApiError(400, "INVALID_VARIANT", "Une variante doit être liée à un produit.");
        const [variant] = await db.select({ id: productVariants.id }).from(productVariants).where(and(eq(productVariants.id, item.variantId), eq(productVariants.productId, item.productId), eq(productVariants.isActive, true))).limit(1);
        if (!variant) throw new ApiError(400, "INVALID_VARIANT", "Cette variante n’appartient pas au produit sélectionné.");
      }
    }

    const saleId = uuidv7();
    const [saleRow] = await db
      .insert(sales)
      .values({
        id: saleId,
        orgId,
        branchId: body.branchId,
        customerId,
        sellerMemberId,
        sellerName,
        totalMinor,
        currency: body.currency,
        paymentMethod: body.paymentMethod,
        status: "completed",
        idempotencyKey: body.idempotencyKey ?? null,
        discountMinor,
        promotionId,
        promotionName,
        cashSessionId,
      })
      .returning({ id: sales.id });

    const itemIds = body.items.map(() => uuidv7());
    await db
      .insert(salesItems)
      .values(
        body.items.map((it, i) => ({
          id: itemIds[i]!,
          orgId,
          saleId: saleRow!.id,
          productId: it.productId ?? null,
          variantId: it.variantId ?? null,
          name: it.name,
          qty: it.qty,
          unitPriceMinor: it.unitPriceMinor,
          totalMinor: it.qty * it.unitPriceMinor,
        })),
      );

    // Decrease stock: one `sale` movement per line (qtyDelta negative).
    if (stockedLines.length > 0) {
      await db
        .insert(stockMovements)
        .values(
          stockedLines.map((it) => ({
            id: uuidv7(),
            orgId,
            branchId: body.branchId,
            productId: it.productId!,
            type: "sale" as const,
            qtyDelta: -it.qty,
            reference: saleRow!.id,
            createdById: userId,
          })),
        );
    }

    // Credit sale: increase the customer's outstanding credit (montant payé).
    if (body.paymentMethod === "credit" && customerId) {
      const paidMinor = totalMinor - discountMinor;
      await db
        .update(customers)
        .set({ creditMinor: sql`${customers.creditMinor} + ${paidMinor}`, updatedAt: new Date() })
        .where(eq(customers.id, customerId));
    }

    await db.insert(activityLog).values({
      orgId, actorId: userId, actorName: sellerName, action: "Vente créée",
      detail: { saleId: saleRow!.id, totalMinor, discountMinor, currency: body.currency, paymentMethod: body.paymentMethod, promotionName, itemCount: body.items.length },
    });

    return {
      saleId: saleRow!.id,
      totalMinor,
      discountMinor,
      customerId,
      duplicate: false,
    };
  });
}

/**
 * Résout l'id du MEMBRE courant (sellerMemberId) dans l'org actif.
 * Utilisé pour filtrer « mes ventes » et calculer la performance individuelle.
 */
async function myMemberId(userId: string, orgId: string): Promise<string> {
  return withTenantDb(orgId, async (db) => {
    const rows = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, orgId)))
      .limit(1);
    if (!rows[0]) throw new ApiError(403, "FORBIDDEN", "Vendeur non trouvé.");
    return rows[0].id;
  });
}

/** Recent sales history for the active org (optionally per branch). */
export async function listSales(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const branchId = query.get("branchId");
  const mine = query.get("mine") === "1";
  const today = query.get("today") === "1";
  const limit = Math.min(Math.max(parseInt(query.get("limit") ?? "30", 10) || 30, 1), 100);
  const conditions: SQL[] = [];
  if (branchId) conditions.push(eq(sales.branchId, branchId));
  if (mine) conditions.push(eq(sales.sellerMemberId, await myMemberId(userId, orgId)));
  if (today) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    conditions.push(gte(sales.createdAt, start));
  }
  return withTenantDb(orgId, (db) =>
    db
      .select({
        id: sales.id,
        branchId: sales.branchId,
        customerId: sales.customerId,
        sellerName: sales.sellerName,
        totalMinor: sales.totalMinor,
        currency: sales.currency,
        paymentMethod: sales.paymentMethod,
        status: sales.status,
        createdAt: sales.createdAt,
      })
      .from(sales)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(sales.createdAt))
      .limit(limit),
  );
}

/**
 * Aggregate the active org's sales for the CURRENT DAY: number of sales and
 * total amount sold (in minor units). Used by the owner's overview/CRM panel.
 */
export async function salesTodayStats(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const branchId = query.get("branchId");
  const mine = query.get("mine") === "1";
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const where = and(
    gte(sales.createdAt, start),
    ...(branchId ? [eq(sales.branchId, branchId)] : []),
    ...(mine ? [eq(sales.sellerMemberId, await myMemberId(userId, orgId))] : []),
  );
  const row = await withTenantDb(orgId, (db) =>
    db
      .select({
        count: sql<number>`count(*)::int`,
        totalMinor: sql<number>`coalesce(sum(${sales.totalMinor}), 0)::bigint`,
      })
      .from(sales)
      .where(where),
  );
  const r = row[0] ?? { count: 0, totalMinor: 0 };
  return { count: Number(r.count), totalMinor: Number(r.totalMinor) };
}

/**
 * TABLEAU DE BORD VENDEUR — performance individuelle du vendeur courant.
 *
 * Rend : CA total (ventes completed), ventes, panier moyen, produits vendus,
 * annulations, remboursements, objectif de CA et taux de réalisation. L'objectif
 * est un objectif de CHIFFRE D'AFFAIRES (jamais un bénéfice).
 */
export async function sellerPerformance(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const memberId = await myMemberId(userId, orgId);
  const branchId = query.get("branchId");
  const period = query.get("period");
  const bounds = periodStart(period);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "sales.view" });
    const conds = [
      eq(sales.orgId, orgId),
      eq(sales.sellerMemberId, memberId),
      eq(sales.status, "completed"),
      ...(bounds ? [gte(sales.createdAt, bounds)] : []),
      ...(branchId ? [eq(sales.branchId, branchId)] : []),
    ];
    const [ca, voided, refunded, productsRows, memberRow] = await Promise.all([
      db.select({ total: sql<number>`coalesce(sum(${sales.totalMinor}), 0)::bigint`, count: sql<number>`count(*)::int` }).from(sales).where(and(...conds)),
      db.select({ n: sql<number>`count(*)::int` }).from(sales).where(and(eq(sales.orgId, orgId), eq(sales.sellerMemberId, memberId), eq(sales.status, "voided"))),
      db.select({ n: sql<number>`count(*)::int` }).from(sales).where(and(eq(sales.orgId, orgId), eq(sales.sellerMemberId, memberId), eq(sales.status, "refunded"))),
      db.select({ qty: sql<number>`coalesce(sum(${salesItems.qty}), 0)::int` }).from(salesItems).innerJoin(sales, eq(salesItems.saleId, sales.id)).where(and(...conds)),
      db.select({ goal: members.sellerGoalMinor }).from(members).where(eq(members.id, memberId)).limit(1),
    ]);
    const revenue = Number(ca[0]?.total ?? 0);
    const saleCount = Number(ca[0]?.count ?? 0);
    const goal = Number(memberRow[0]?.goal ?? 0);
    return {
      revenue,
      salesCount: saleCount,
      avgBasket: saleCount > 0 ? Math.round(revenue / saleCount) : 0,
      productsSold: Number(productsRows[0]?.qty ?? 0),
      voided: Number(voided[0]?.n ?? 0),
      refunded: Number(refunded[0]?.n ?? 0),
      goalMinor: goal,
      goalAchieved: goal > 0 ? Math.round((revenue * 100) / goal) : null,
      goalReached: goal > 0 ? revenue >= goal : null,
      period: period ?? "all",
    };
  });
}

/** Début de période (jour/semaine/mois) pour la performance vendeur. */
function periodStart(period: string | null): Date | null {
  if (!period || period === "all") return null;
  const now = new Date();
  if (period === "day") { const d = new Date(now); d.setHours(0, 0, 0, 0); return d; }
  if (period === "week") { const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - d.getDay()); return d; }
  if (period === "month") { const d = new Date(now); d.setDate(1); d.setHours(0, 0, 0, 0); return d; }
  return null;
}

/**
 * ADR-0025 — ANNULATION d'une vente (statut `voided`).
 *
 * L'annulation est un ANNULATION COMPTABILISEE, pas une suppression : la vente
 * reste dans l'historique avec son statut. Le stock est restauré (mouvement
 * `return` positif) et le crédit client est re-ajusté si la vente était à
 * crédit. L'opération est atomique et verrouillée sur les produits.
 *
 * Permission : `sales.cancel`.
 */
export async function cancelSale(headers: Headers, saleId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "sales.cancel" });

    const [sale] = await db
      .select({
        id: sales.id,
        branchId: sales.branchId,
        customerId: sales.customerId,
        paymentMethod: sales.paymentMethod,
        totalMinor: sales.totalMinor,
        discountMinor: sales.discountMinor,
        status: sales.status,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.orgId, orgId)))
      .limit(1);
    if (!sale) throw new ApiError(404, "NOT_FOUND", "Vente introuvable.");
    if (sale.status !== "completed") {
      throw new ApiError(409, "INVALID_STATE", "Cette vente n'est pas en état de être annulée.");
    }

    // Restauration du stock : une ligne `return` positive par produit stocké.
    const items = await db
      .select({ productId: salesItems.productId, qty: salesItems.qty })
      .from(salesItems)
      .where(eq(salesItems.saleId, saleId));
    const byProduct = new Map<string, number>();
    for (const it of items) {
      if (!it.productId) continue;
      byProduct.set(it.productId, (byProduct.get(it.productId) ?? 0) + it.qty);
    }
    for (const [productId, qty] of byProduct) {
      await lockProduct(db, orgId, productId);
      await db.insert(stockMovements).values({
        id: uuidv7(),
        orgId,
        branchId: sale.branchId,
        productId,
        type: "return",
        qtyDelta: qty,
        reference: sale.id,
        reason: "annulation de vente",
        createdById: userId,
      });
    }

    // Statut annulé.
    await db
      .update(sales)
      .set({ status: "voided", updatedAt: new Date() })
      .where(eq(sales.id, saleId));

    // Crédit client : on reverse le montant payé (crédit → 0).
    if (sale.paymentMethod === "credit" && sale.customerId) {
      const paidMinor = Number(sale.totalMinor) - Number(sale.discountMinor);
      await db
        .update(customers)
        .set(
          { creditMinor: sql`GREATEST(${customers.creditMinor} - ${paidMinor}, 0)`, updatedAt: new Date() },
        )
        .where(eq(customers.id, sale.customerId));
    }

    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Vente annulée", detail: { saleId, totalMinor: Number(sale.totalMinor) - Number(sale.discountMinor) } });
    return { ok: true, saleId, status: "voided" as const };
  });
}

/**
 * ADR-0025 — REMBOURSEMENT d'une vente (statut `refunded`).
 *
 * Diffère de l'annulation : le remboursement est un retour de marchandises
 * après encaissement — on restaure le stock ET on reverse l'argent au client.
 * La vente garde son historique, avec le statut `refunded`.
 *
 * Permission : `sales.refund`.
 */
export async function refundSale(headers: Headers, saleId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "sales.refund" });

    const [sale] = await db
      .select({
        id: sales.id,
        branchId: sales.branchId,
        customerId: sales.customerId,
        paymentMethod: sales.paymentMethod,
        totalMinor: sales.totalMinor,
        discountMinor: sales.discountMinor,
        status: sales.status,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.orgId, orgId)))
      .limit(1);
    if (!sale) throw new ApiError(404, "NOT_FOUND", "Vente introuvable.");
    if (sale.status !== "completed") {
      throw new ApiError(409, "INVALID_STATE", "Cette vente n'est pas en état de être remboursée.");
    }

    // Restauration du stock.
    const items = await db
      .select({ productId: salesItems.productId, qty: salesItems.qty })
      .from(salesItems)
      .where(eq(salesItems.saleId, saleId));
    const byProduct = new Map<string, number>();
    for (const it of items) {
      if (!it.productId) continue;
      byProduct.set(it.productId, (byProduct.get(it.productId) ?? 0) + it.qty);
    }
    for (const [productId, qty] of byProduct) {
      await lockProduct(db, orgId, productId);
      await db.insert(stockMovements).values({
        id: uuidv7(),
        orgId,
        branchId: sale.branchId,
        productId,
        type: "return",
        qtyDelta: qty,
        reference: sale.id,
        reason: "remboursement de vente",
        createdById: userId,
      });
    }

    // Statut remboursé.
    await db
      .update(sales)
      .set({ status: "refunded", updatedAt: new Date() })
      .where(eq(sales.id, saleId));

    // Crédit client : on reverse le montant payé.
    if (sale.paymentMethod === "credit" && sale.customerId) {
      const paidMinor = Number(sale.totalMinor) - Number(sale.discountMinor);
      await db
        .update(customers)
        .set(
          { creditMinor: sql`GREATEST(${customers.creditMinor} - ${paidMinor}, 0)`, updatedAt: new Date() },
        )
        .where(eq(customers.id, sale.customerId));
    }

    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Vente remboursée", detail: { saleId, totalMinor: Number(sale.totalMinor) - Number(sale.discountMinor) } });
    return { ok: true, saleId, status: "refunded" as const };
  });
}
