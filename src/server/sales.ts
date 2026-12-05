import { eq, and, gte, sql, desc, inArray, type SQL } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { getAuthDb } from "../auth/db";
import { members, users } from "../db/schema/auth";
import { cashSessions } from "../db/schema/cash";
import { branches, branchAccess, organizations } from "../db/schema/org";
import { calendarPeriodStart } from "../lib/calendar";
import { products, stockMovements } from "../db/schema/catalog";
import { customers, sales, salesItems, promotions } from "../db/schema/sales";
import { receivablePayments } from "../db/schema/receivables";
import { activityLog } from "../db/schema/sections";
import { calculatePromotionDiscount } from "./promotions";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";
import { parseRoleList } from "./rbac/permissions";
import { lockProduct } from "./inventory";
import { money, notifyLowStock, notifySafe, SUPERVISORS } from "./notifications";
import { planStockMovements, resolveSaleLines, reverseSaleMovements } from "./sale-lines";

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
  /** 0022 — sell a whole packaging (casier, carton…) at its own price. */
  packagingId: z.string().uuid().optional(),
  name: z.string().min(1).max(200),
  /**
   * Integer (legacy) or up to 3 decimals for divisible units (1.235 kg).
   * The server checks that qty × factor is a whole number of base units.
   */
  qty: z.union([z.number().positive().max(99_999), z.string().trim().min(1).max(12)]),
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

/** List authorized customers from the session's active organization only. */
export async function listCustomers(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const requestedBranchId = query.get("branchId");
  if (requestedBranchId && !z.string().uuid().safeParse(requestedBranchId).success) {
    throw new ApiError(400, "INVALID", "Identifiant de succursale invalide.");
  }

  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "customers.view" });

    const [membership] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, orgId)))
      .limit(1);
    const roles = parseRoleList(membership?.role ?? "");
    const organizationWide = roles.some((role) => role === "owner" || role === "admin");
    let visibleBranchIds: string[] | null = null;

    if (requestedBranchId) {
      if (!organizationWide) {
        const grants = await db
          .select({ branchId: branchAccess.branchId })
          .from(branchAccess)
          .where(
            and(
              eq(branchAccess.userId, userId),
              eq(branchAccess.orgId, orgId),
              eq(branchAccess.branchId, requestedBranchId),
              eq(branchAccess.status, "active"),
            ),
          )
          .limit(1);
        if (grants.length === 0) {
          throw new ApiError(403, "FORBIDDEN", "Vous n’avez pas accès aux clients de cette succursale.");
        }
      } else {
        // Do not disclose whether a foreign-tenant branch exists.
        const branch = await db
          .select({ id: branches.id })
          .from(branches)
          .where(and(eq(branches.id, requestedBranchId), eq(branches.orgId, orgId)))
          .limit(1);
        if (branch.length === 0) {
          throw new ApiError(404, "NOT_FOUND", "Succursale introuvable.");
        }
      }
      visibleBranchIds = [requestedBranchId];
    } else if (!organizationWide) {
      const grants = await db
        .select({ branchId: branchAccess.branchId })
        .from(branchAccess)
        .where(and(eq(branchAccess.userId, userId), eq(branchAccess.orgId, orgId), eq(branchAccess.status, "active")));
      visibleBranchIds = [...new Set(grants.map((grant) => grant.branchId))];
      if (visibleBranchIds.length === 0) return [];
    }

    const conditions = [eq(customers.orgId, orgId)];
    if (visibleBranchIds) conditions.push(inArray(customers.branchId, visibleBranchIds));

    return db
      .select({
        id: customers.id,
        branchId: customers.branchId,
        name: customers.name,
        phone: customers.phone,
        note: customers.note,
        creditMinor: customers.creditMinor,
        creditUsdMinor: customers.creditUsdMinor,
        creditCdfMinor: customers.creditCdfMinor,
        createdAt: customers.createdAt,
      })
      .from(customers)
      .where(and(...conditions))
      .orderBy(customers.name);
  });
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

  if (body.paymentMethod === "credit" && !body.customerId && !body.customerName) {
    throw new ApiError(400, "INVALID", "Un client est nécessaire pour une vente à crédit.");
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

    // Explicit owner authority for monetary exceptions. Active promotions are
    // pre-approved by their creator and do not count as manual discounts.
    if (body.discountMinor && body.discountMinor > 0 && !body.promotionId) {
      await authorize(db, { userId, permission: "sales.discount", branchId: body.branchId });
    }
    if (body.paymentMethod === "credit") {
      await authorize(db, { userId, permission: "sales.credit", branchId: body.branchId });
    }

    // Resolve the seller (member id + display name) for the receipt.
    // The member row is tenant data; the display name lives on the platform
    // `user` table, which the tenant role must NOT read (production least
    // privilege — role vanny_tenant_app). It is read through the auth role.
    const sellerRows = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, orgId)))
      .limit(1);
    if (sellerRows.length === 0) {
      throw new ApiError(403, "FORBIDDEN", "Vendeur non trouvé.");
    }
    const sellerMemberId = sellerRows[0]!.id;
    const [sellerUser] = await getAuthDb()
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!sellerUser) {
      throw new ApiError(403, "FORBIDDEN", "Vendeur non trouvé.");
    }
    const sellerName = sellerUser.name;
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
    } else if (body.customerName) {
      const existing = await db
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.orgId, orgId), eq(customers.name, body.customerName)))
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
            name: body.customerName,
            phone: body.customerPhone ?? null,
            creditMinor: 0,
            createdBy: userId,
          })
          .returning({ id: customers.id });
        customerId = created!.id;
      }
    }

    // 0022 — resolve every line: exact quantity (unit/packaging), variant,
    // standard price (packaging → variant → branch → catalogue), cost snapshot.
    const lines = await resolveSaleLines(db, orgId, body.branchId, body.currency, body.items);
    const totalMinor = lines.reduce((a, l) => a + l.lineTotal, 0);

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
      // Lines passed as (1 × line total) so decimal quantities stay exact.
      const applied = calculatePromotionDiscount(
        promo,
        body.currency,
        lines.map((l) => ({ productId: l.productId ?? undefined, qty: 1, unitPriceMinor: l.lineTotal })),
      );
      promotionId = applied.id;
      promotionName = applied.name;
      discountMinor = applied.discountMinor;
    }
    if (discountMinor > totalMinor) {
      throw new ApiError(400, "INVALID_DISCOUNT", "La remise ne peut pas dépasser le total de la vente.");
    }

    // --- ACTION DE STOCK : verrous advisory triés + vérification dans la bonne
    // portée (produit / variante / lots FEFO / ingrédients de recette). Un
    // service ne crée jamais de mouvement. Rien n'est écrit si le stock manque.
    const plannedMovements = await planStockMovements(db, orgId, body.branchId, lines);

    // The server, not the browser, decides whether a submitted unit price is
    // the configured price. Any free-text or negotiated line needs owner-only
    // sales.price_override permission.
    const hasPriceOverride = lines.some(
      (l) => l.standardPrice === null || l.input.unitPriceMinor !== l.standardPrice,
    );
    if (hasPriceOverride) {
      await authorize(db, { userId, permission: "sales.price_override", branchId: body.branchId });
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

    await db
      .insert(salesItems)
      .values(
        lines.map((l) => ({
          id: uuidv7(),
          orgId,
          saleId: saleRow!.id,
          productId: l.productId,
          variantId: l.variantId,
          name: l.input.name,
          qty: l.qtyInt,
          unitPriceMinor: l.input.unitPriceMinor,
          unitCostMinor: l.unitCost,
          costCurrency: l.unitCost == null ? null : body.currency,
          totalMinor: l.lineTotal,
          qtyDecimal: l.qtyDecimal,
          qtyBase: l.qtyBase,
          unitLabel: l.unitLabel,
          packagingId: l.packagingId,
          lineCostMinor: l.lineCost,
        })),
      );

    // Decrease stock: traced `sale` / `consumption` movements (qtyDelta < 0).
    if (plannedMovements.length > 0) {
      await db.insert(stockMovements).values(
        plannedMovements.map((m) => ({
          id: uuidv7(),
          orgId,
          branchId: body.branchId,
          productId: m.productId,
          variantId: m.variantId,
          batchId: m.batchId,
          type: m.type,
          qtyDelta: m.qtyDelta,
          reference: saleRow!.id,
          reason: m.reason,
          createdById: userId,
        })),
      );
    }

    // Credit sale: increase the customer's outstanding credit (montant payé).
    if (body.paymentMethod === "credit" && customerId) {
      const paidMinor = totalMinor - discountMinor;
      await db
        .update(customers)
        .set(body.currency === "USD"
          ? { creditUsdMinor: sql`${customers.creditUsdMinor} + ${paidMinor}`, updatedAt: new Date() }
          : { creditCdfMinor: sql`${customers.creditCdfMinor} + ${paidMinor}`, updatedAt: new Date() })
        .where(and(eq(customers.id, customerId), eq(customers.orgId, orgId)));
    }

    await db.insert(activityLog).values({
      orgId, actorId: userId, actorName: sellerName, action: "Vente créée",
      detail: { saleId: saleRow!.id, totalMinor, discountMinor, currency: body.currency, paymentMethod: body.paymentMethod, promotionName, itemCount: body.items.length, hasPriceOverride },
    });

    // 0023 — notifications (never block the sale: notifySafe uses a savepoint).
    await notifyLowStock(db, orgId, body.branchId, plannedMovements.map((m) => ({ productId: m.productId, qtyDelta: m.qtyDelta })));
    if (body.paymentMethod === "credit") {
      await notifySafe(db, {
        orgId, type: "sale.credit",
        title: `Vente à crédit : ${money(totalMinor - discountMinor, body.currency)}`,
        body: `Par ${sellerName}. À encaisser plus tard.`,
        link: "/admin?section=credits",
        permission: SUPERVISORS, branchId: body.branchId, excludeUserId: userId,
      });
    } else {
      await notifySafe(db, {
        orgId, type: "sale.created",
        title: `Vente : ${money(totalMinor - discountMinor, body.currency)}`,
        body: `Par ${sellerName} · ${body.items.length} article(s)`,
        link: "/admin?section=sales",
        permission: "members.invite", branchId: body.branchId, excludeUserId: userId,
      });
    }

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

/**
 * Apply branch grants to sales reads. Owners and org admins may request the
 * complete organization; other members see only explicitly assigned branches.
 */
async function visibleSalesBranches(
  db: import("../db/tenant").TenantDb,
  orgId: string,
  userId: string,
  requestedBranchId: string | null,
): Promise<string[] | null> {
  const [member] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.userId, userId), eq(members.organizationId, orgId)))
    .limit(1);
  const roles = parseRoleList(member?.role ?? "");
  if (roles.some((role) => role === "owner" || role === "admin")) {
    return requestedBranchId ? [requestedBranchId] : null;
  }
  const grants = await db
    .select({ branchId: branchAccess.branchId })
    .from(branchAccess)
    .where(and(eq(branchAccess.userId, userId), eq(branchAccess.orgId, orgId), eq(branchAccess.status, "active")));
  const allowed = grants.map((grant) => grant.branchId);
  if (requestedBranchId && !allowed.includes(requestedBranchId)) {
    throw new ApiError(403, "FORBIDDEN", "Vous n’avez pas accès aux ventes de cette succursale.");
  }
  return requestedBranchId ? [requestedBranchId] : allowed;
}

/** Recent sales history for the active org (optionally per branch). */
export async function listSales(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const branchId = query.get("branchId");
  const mine = query.get("mine") === "1";
  const today = query.get("today") === "1";
  const limit = Math.min(Math.max(parseInt(query.get("limit") ?? "30", 10) || 30, 1), 100);
  const mineMemberId = mine ? await myMemberId(userId, orgId) : null;
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "sales.view" });
    const conditions: SQL[] = [eq(sales.orgId, orgId)];
    if (today) {
      const [organization] = await db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
      const start = calendarPeriodStart("day", organization?.timezone ?? "Africa/Kinshasa");
      if (start) conditions.push(gte(sales.createdAt, start));
    }
    const visibleBranches = await visibleSalesBranches(db, orgId, userId, branchId);
    if (visibleBranches) conditions.push(inArray(sales.branchId, visibleBranches));
    if (mineMemberId) conditions.push(eq(sales.sellerMemberId, mineMemberId));
    return db
      .select({
        id: sales.id,
        branchId: sales.branchId,
        customerId: sales.customerId,
        sellerName: sales.sellerName,
        totalMinor: sales.totalMinor,
        discountMinor: sales.discountMinor,
        currency: sales.currency,
        paymentMethod: sales.paymentMethod,
        status: sales.status,
        createdAt: sales.createdAt,
      })
      .from(sales)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(sales.createdAt))
      .limit(limit);
  });
}

/**
 * Aggregate the active org's sales for the CURRENT DAY: number of sales and
 * total amount sold (in minor units). Used by the owner's overview/CRM panel.
 */
export async function salesTodayStats(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const branchId = query.get("branchId");
  const mine = query.get("mine") === "1";
  const mineMemberId = mine ? await myMemberId(userId, orgId) : null;
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "sales.view" });
    const [organization] = await db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    const start = calendarPeriodStart("day", organization?.timezone ?? "Africa/Kinshasa")!;
    const visibleBranches = await visibleSalesBranches(db, orgId, userId, branchId);
    const conditions: SQL[] = [
      eq(sales.orgId, orgId),
      eq(sales.status, "completed"),
      gte(sales.createdAt, start),
    ];
    if (visibleBranches) conditions.push(inArray(sales.branchId, visibleBranches));
    if (mineMemberId) conditions.push(eq(sales.sellerMemberId, mineMemberId));
    const rows = await db
      .select({
        currency: sales.currency,
        count: sql<number>`count(*)::int`,
        totalMinor: sql<number>`coalesce(sum(${sales.totalMinor} - ${sales.discountMinor}), 0)::bigint`,
      })
      .from(sales)
      .where(and(...conditions))
      .groupBy(sales.currency);
    const totalByCurrency: { USD: number; CDF: number } = { USD: 0, CDF: 0 };
    let count = 0;
    for (const row of rows) {
      if (row.currency === "USD" || row.currency === "CDF") totalByCurrency[row.currency] = Number(row.totalMinor);
      count += Number(row.count);
    }
    return { count, totalByCurrency };
  });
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
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "sales.view" });
    const [organization] = await db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    const bounds = periodStart(period, organization?.timezone ?? "Africa/Kinshasa");
    const conds = [
      eq(sales.orgId, orgId),
      eq(sales.sellerMemberId, memberId),
      eq(sales.status, "completed"),
      ...(bounds ? [gte(sales.createdAt, bounds)] : []),
      ...(branchId ? [eq(sales.branchId, branchId)] : []),
    ];
    const [ca, voided, refunded, productsRows, memberRow] = await Promise.all([
      db.select({ total: sql<number>`coalesce(sum(${sales.totalMinor} - ${sales.discountMinor}), 0)::bigint`, count: sql<number>`count(*)::int` }).from(sales).where(and(...conds)),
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

/** Début de période calendaire dans le fuseau de l'entreprise. */
function periodStart(period: string | null, timeZone: string): Date | null {
  if (!period || period === "all") return null;
  if (period === "day" || period === "week" || period === "month") {
    return calendarPeriodStart(period, timeZone);
  }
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
export async function cancelSale(headers: Headers, saleId: string, reason?: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    // 0024 — authorized below against the sale's OWN branch (the role of the
    // assignment there), not the person's main role. RLS keeps it in-org.

    const [sale] = await db
      .select({
        id: sales.id,
        branchId: sales.branchId,
        customerId: sales.customerId,
        paymentMethod: sales.paymentMethod,
        currency: sales.currency,
        totalMinor: sales.totalMinor,
        discountMinor: sales.discountMinor,
        status: sales.status,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.orgId, orgId)))
      .limit(1);
    if (!sale) throw new ApiError(404, "NOT_FOUND", "Vente introuvable.");
    // 0024 — the right must hold in the sale's OWN branch (assignment role).
    await authorize(db, { userId, permission: "sales.cancel", branchId: sale.branchId });
    if (sale.status !== "completed") {
      throw new ApiError(409, "INVALID_STATE", "Cette vente n'est pas en état de être annulée.");
    }
    if (sale.paymentMethod === "credit" && (await db.select({ id: receivablePayments.id }).from(receivablePayments)
      .where(and(eq(receivablePayments.orgId, orgId), eq(receivablePayments.saleId, saleId))).limit(1)).length) {
      throw new ApiError(409, "PAYMENT_ALREADY_RECORDED", "Cette vente a déjà reçu un règlement. Traitez d’abord le remboursement du règlement pour préserver la comptabilité.");
    }

    // 0022: replay EXACTLY the sale's movements in reverse (variant, lot and
    // recipe ingredients included). Legacy sales without movements fall back
    // to the historical per-product restoration from the sale lines.
    const reversed = await reverseSaleMovements(db, orgId, sale, userId, "annulation de vente", uuidv7);
    if (!reversed) {
      const items = await db
        .select({ productId: salesItems.productId, qty: salesItems.qty, qtyBase: salesItems.qtyBase, kind: products.kind })
        .from(salesItems)
        .leftJoin(products, eq(products.id, salesItems.productId))
        .where(eq(salesItems.saleId, saleId));
      const byProduct = new Map<string, number>();
      for (const it of items) {
        // Only pre-0022 lines (qty_base NULL) of stocked goods: a 0022 line
        // without movements is a service/dish that never touched the stock.
        if (!it.productId || it.qtyBase !== null || it.kind !== "product") continue;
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
        .set(sale.currency === "USD"
          ? { creditUsdMinor: sql`GREATEST(${customers.creditUsdMinor} - ${paidMinor}, 0)`, updatedAt: new Date() }
          : { creditCdfMinor: sql`GREATEST(${customers.creditCdfMinor} - ${paidMinor}, 0)`, updatedAt: new Date() })
        .where(and(eq(customers.id, sale.customerId), eq(customers.orgId, orgId)));
    }

    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Vente annulée", detail: { saleId, totalMinor: Number(sale.totalMinor) - Number(sale.discountMinor), reason: reason ?? null } });
    await notifySafe(db, {
      orgId, type: "sale.cancelled",
      title: `Vente annulée : ${money(Number(sale.totalMinor) - Number(sale.discountMinor), sale.currency)}`,
      body: reason ? `Motif : ${reason}` : "Aucun motif indiqué.",
      link: "/admin?section=sales",
      permission: SUPERVISORS, branchId: sale.branchId, excludeUserId: userId,
    });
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
export async function refundSale(headers: Headers, saleId: string, reason?: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    // 0024 — authorized below against the sale's OWN branch.

    const [sale] = await db
      .select({
        id: sales.id,
        branchId: sales.branchId,
        customerId: sales.customerId,
        paymentMethod: sales.paymentMethod,
        currency: sales.currency,
        totalMinor: sales.totalMinor,
        discountMinor: sales.discountMinor,
        status: sales.status,
      })
      .from(sales)
      .where(and(eq(sales.id, saleId), eq(sales.orgId, orgId)))
      .limit(1);
    if (!sale) throw new ApiError(404, "NOT_FOUND", "Vente introuvable.");
    // 0024 — the right must hold in the sale's OWN branch (assignment role).
    await authorize(db, { userId, permission: "sales.refund", branchId: sale.branchId });
    if (sale.status !== "completed") {
      throw new ApiError(409, "INVALID_STATE", "Cette vente n'est pas en état de être remboursée.");
    }
    if (sale.paymentMethod === "credit" && (await db.select({ id: receivablePayments.id }).from(receivablePayments)
      .where(and(eq(receivablePayments.orgId, orgId), eq(receivablePayments.saleId, saleId))).limit(1)).length) {
      throw new ApiError(409, "PAYMENT_ALREADY_RECORDED", "Cette vente a déjà reçu un règlement. Traitez d’abord le remboursement du règlement pour préserver la comptabilité.");
    }

    // Restauration du stock.
    // 0022: replay EXACTLY the sale's movements in reverse (variant, lot and
    // recipe ingredients included). Legacy sales without movements fall back
    // to the historical per-product restoration from the sale lines.
    const reversed = await reverseSaleMovements(db, orgId, sale, userId, "remboursement de vente", uuidv7);
    if (!reversed) {
      const items = await db
        .select({ productId: salesItems.productId, qty: salesItems.qty, qtyBase: salesItems.qtyBase, kind: products.kind })
        .from(salesItems)
        .leftJoin(products, eq(products.id, salesItems.productId))
        .where(eq(salesItems.saleId, saleId));
      const byProduct = new Map<string, number>();
      for (const it of items) {
        // Only pre-0022 lines (qty_base NULL) of stocked goods: a 0022 line
        // without movements is a service/dish that never touched the stock.
        if (!it.productId || it.qtyBase !== null || it.kind !== "product") continue;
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
        .set(sale.currency === "USD"
          ? { creditUsdMinor: sql`GREATEST(${customers.creditUsdMinor} - ${paidMinor}, 0)`, updatedAt: new Date() }
          : { creditCdfMinor: sql`GREATEST(${customers.creditCdfMinor} - ${paidMinor}, 0)`, updatedAt: new Date() })
        .where(and(eq(customers.id, sale.customerId), eq(customers.orgId, orgId)));
    }

    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Vente remboursée", detail: { saleId, totalMinor: Number(sale.totalMinor) - Number(sale.discountMinor), reason: reason ?? null } });
    await notifySafe(db, {
      orgId, type: "sale.cancelled",
      title: `Vente remboursée : ${money(Number(sale.totalMinor) - Number(sale.discountMinor), sale.currency)}`,
      body: reason ? `Motif : ${reason}` : "Aucun motif indiqué.",
      link: "/admin?section=sales",
      permission: SUPERVISORS, branchId: sale.branchId, excludeUserId: userId,
    });
    return { ok: true, saleId, status: "refunded" as const };
  });
}
