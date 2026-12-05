/**
 * Phase 3 — RAPPORTS / BI (tableau de bord multi-boutiques).
 *
 * Toutes les statistiques sont calculées en base à partir des données réelles
 * (ventes completed, ledger de stock, dépenses, crédits clients) — jamais
 * mémorisées ni fabriquées. Les montants sont en minor units (ADR-0005).
 *
 * Règles métier :
 *  - CA (chiffre d'affaires) = somme des ventes `completed` sur la période.
 *    Les ventes `voided` / `refunded` ne comptent PAS dans le CA.
 *  - Panier moyen = CA / nombre de ventes completed.
 *  - Bénéfice brut = CA - coût des produits vendus (coût dans la devise de
 *    la vente). Un produit sans coût contribue un bénéfice de 0 (comme
 *    `computeMargin` — on ne fabrique jamais un chiffre).
 *  - Marge = bénéfice brut / CA * 100 (% du prix de vente).
 *  - Valeur du stock = somme (qty × coût d'achat) sur le ledger.
 *  - Créances = somme des soldes crédits clients (crédits non encore encais).
 *  - CA ≠ bénéfice : les dépenses viennent en déduction du bénéfice, pas du CA.
 *
 * Chaque fonction est tenant-scoped (org_id via RLS) et gated par
 * `authorize()` (`reports.view`).
 */
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { withTenantDb } from "../db/tenant";
import { requireActiveOrg } from "./members";
import { authorizeBranchScope } from "./rbac/authorize";
import { sales, salesItems, customers } from "../db/schema/sales";
import { products } from "../db/schema/catalog";
import { branches, organizations } from "../db/schema/org";
import { calendarPeriodStart } from "../lib/calendar";
import { expenses } from "../db/schema/sections";

/** Périodes supportées par le tableau de bord. */
export const REPORT_PERIODS = ["day", "week", "month", "year", "all"] as const;
export type ReportPeriod = (typeof REPORT_PERIODS)[number];

/** Normalise une période utilisateur en `ReportPeriod` valide. */
function normalizePeriod(raw: string | null): ReportPeriod {
  const p = (raw ?? "month").toLowerCase();
  return (REPORT_PERIODS as readonly string[]).includes(p)
    ? (p as ReportPeriod)
    : "month";
}

/** Somme d'un aggregate bigint → number (les montants sont en minor units). */
function toNum(v: unknown): number {
  return Number(v ?? 0);
}

/** Agrège un flux de montants par devise en { USD, CDF, total }. */
function bucketByCurrency(rows: Array<{ currency: string; amount: unknown }>) {
  const out: { USD: number; CDF: number; total: number | null } = { USD: 0, CDF: 0, total: 0 };
  const currencies = new Set<string>();
  for (const r of rows) {
    const amt = toNum(r.amount);
    if (r.currency === "USD") out.USD += amt;
    else if (r.currency === "CDF") out.CDF += amt;
    currencies.add(r.currency);
  }
  // Currency totals are never added together: dollars + francs are not a unit.
  out.total = currencies.has("USD") && currencies.has("CDF") ? null : out.USD + out.CDF;
  return out;
}

/**
 * Chiffre d'affaires + nombre de ventes pour une période (ventes completed
 * seulement). Utilisée par `reportsOverview` pour produire le CA jour/semaine/
 * mois/total et par les tests pour vérifier que les stats correspondent aux
 * transactions réelles.
 */
async function caForPeriod(
  db: import("../db/tenant").TenantDb,
  orgId: string,
  start: Date | null,
  branchIds: string[] | null,
): Promise<{
  revenue: { USD: number; CDF: number; total: number | null };
  count: number;
  countByCurrency: { USD: number; CDF: number };
}> {
  const conditions = [
    eq(sales.orgId, orgId),
    eq(sales.status, "completed"),
    ...(start ? [gte(sales.createdAt, start)] : []),
    ...(branchIds ? [inArray(sales.branchId, branchIds)] : []),
  ];
  const rows = await db
    .select({
      currency: sales.currency,
      amount: sql<number>`sum(${sales.totalMinor} - ${sales.discountMinor})::bigint`,
      count: sql<number>`count(*)::int`,
    })
    .from(sales)
    .where(and(...conditions))
    .groupBy(sales.currency);
  const countByCurrency = { USD: 0, CDF: 0 };
  let count = 0;
  for (const r of rows) {
    const rowCount = toNum(r.count);
    count += rowCount;
    if (r.currency === "USD" || r.currency === "CDF") countByCurrency[r.currency] = rowCount;
  }
  return { revenue: bucketByCurrency(rows), count, countByCurrency };
}

/**
 * TABLEAU DE BORD COMPLET — l'endpoint unique du BI.
 *
 * GET /api/reports?period=day|week|month|all&branchId=
 *
 * Retourne : CA (jour/semaine/mois/total), ventes, panier moyen, clients,
 * bénéfice brut + marge, dépenses, valeur du stock, créances, top/flop
 * produits, performance par boutique et par vendeur.
 */
export async function reportsOverview(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const period = normalizePeriod(query.get("period"));
  const branchId = query.get("branchId") ?? null;

  return withTenantDb(orgId, async (db) => {
    // 0024 — Owner/Admin: whole company. Others: ONLY the branches where
    // their assignment allows reports (a branch manager sees his branch).
    const scope = await authorizeBranchScope(db, { userId, permission: "reports.view", branchId });
    const branchIds = scope.branchIds;
    const [organization] = await db.select({ timezone: organizations.timezone }).from(organizations)
      .where(eq(organizations.id, orgId)).limit(1);
    const timeZone = organization?.timezone ?? "Africa/Kinshasa";
    const bounds = { start: calendarPeriodStart(period, timeZone) };

    // ---- CA par période (jour / semaine / mois / année / total) ----------
    const dayBounds = { start: calendarPeriodStart("day", timeZone) };
    const weekBounds = { start: calendarPeriodStart("week", timeZone) };
    const monthBounds = { start: calendarPeriodStart("month", timeZone) };
    const yearBounds = { start: calendarPeriodStart("year", timeZone) };
    const [day, week, month, year, all] = await Promise.all([
      caForPeriod(db, orgId, dayBounds.start, branchIds),
      caForPeriod(db, orgId, weekBounds.start, branchIds),
      caForPeriod(db, orgId, monthBounds.start, branchIds),
      caForPeriod(db, orgId, yearBounds.start, branchIds),
      caForPeriod(db, orgId, null, branchIds),
    ]);

    // CA de la période sélectionnée (pour panier moyen etc.).
    const selected =
      period === "day"
        ? day
        : period === "week"
          ? week
          : period === "month"
            ? month
            : period === "year"
              ? year
              : all;

    // ---- Top / flop produits (CA par produit, ventes completed) ----------
    const productConds = [
      eq(sales.orgId, orgId),
      eq(sales.status, "completed"),
      ...(bounds.start ? [gte(sales.createdAt, bounds.start)] : []),
      ...(branchIds ? [inArray(sales.branchId, branchIds)] : []),
    ];
    const productRows = await db
      .select({
        productId: salesItems.productId,
        name: salesItems.name,
        currency: sales.currency,
        // 0022: decimal lines (1.5 kg) count their exact quantity.
        qty: sql<number>`sum(coalesce(${salesItems.qtyDecimal}, ${salesItems.qty}::numeric))::float8`,
        revenue: sql<number>`sum(${salesItems.totalMinor})::bigint`,
      })
      .from(salesItems)
      .innerJoin(sales, eq(salesItems.saleId, sales.id))
      .where(and(...productConds))
      .groupBy(salesItems.productId, salesItems.name, sales.currency);
    const ranked = productRows
      .map((r) => ({
        productId: r.productId,
        name: r.name,
        currency: r.currency,
        qty: toNum(r.qty),
        revenue: toNum(r.revenue),
      }))
      .sort((a, b) => b.revenue - a.revenue);
    const topProducts = ranked.slice(0, 8);
    const flopProducts = ranked.slice(-8).reverse();

    // ---- Bénéfice historique exact uniquement si tous les coûts snapshots existent.
    // Les lignes plus anciennes (ou produits sans coût défini à la vente) restent
    // null : le coût catalogue actuel n'est jamais substitué à un coût historique.
    const profitRows = await db
      .select({
        currency: sales.currency,
        cost: sql<number>`sum(case
          when ${salesItems.unitCostMinor} is not null and ${salesItems.costCurrency} = ${sales.currency}
          then coalesce(${salesItems.lineCostMinor}, ${salesItems.qty} * ${salesItems.unitCostMinor})
          else 0 end)::bigint`,
        missingCostCount: sql<number>`sum(case
          when ${salesItems.productId} is null
            or ${salesItems.unitCostMinor} is null
            or ${salesItems.costCurrency} IS DISTINCT FROM ${sales.currency}
          then 1 else 0 end)::int`,
      })
      .from(salesItems)
      .innerJoin(sales, eq(salesItems.saleId, sales.id))
      .leftJoin(products, eq(salesItems.productId, products.id))
      .where(and(...productConds))
      .groupBy(sales.currency);
    const knownCosts: { USD: number; CDF: number } = { USD: 0, CDF: 0 };
    const incompleteCosts: { USD: boolean; CDF: boolean } = { USD: false, CDF: false };
    for (const row of profitRows) {
      if (row.currency === "USD" || row.currency === "CDF") {
        knownCosts[row.currency] = toNum(row.cost);
        incompleteCosts[row.currency] = toNum(row.missingCostCount) > 0;
      }
    }
    const profitBuckets = {
      USD: incompleteCosts.USD ? null : selected.revenue.USD - knownCosts.USD,
      CDF: incompleteCosts.CDF ? null : selected.revenue.CDF - knownCosts.CDF,
      total: null,
    };
    const marginPct = {
      USD: profitBuckets.USD != null && selected.revenue.USD > 0
        ? Math.round((profitBuckets.USD * 1000) / selected.revenue.USD) / 10
        : null,
      CDF: profitBuckets.CDF != null && selected.revenue.CDF > 0
        ? Math.round((profitBuckets.CDF * 1000) / selected.revenue.CDF) / 10
        : null,
    };

    // ---- Dépenses (sorties d'argent hors caisse) -------------------------
    const expenseConds = [
      eq(expenses.orgId, orgId),
      ...(bounds.start ? [gte(expenses.createdAt, bounds.start)] : []),
    ];
    if (branchIds) expenseConds.push(inArray(expenses.branchId, branchIds));
    const expenseRows = await db
      .select({ currency: expenses.currency, amount: sql<number>`sum(${expenses.amountMinor})::bigint` })
      .from(expenses)
      .where(and(...expenseConds))
      .groupBy(expenses.currency);
    const expensesTotal = bucketByCurrency(expenseRows);

    // ---- Clients + créances ---------------------------------------------
    const customerConds = [eq(customers.orgId, orgId)];
    if (branchIds) customerConds.push(inArray(customers.branchId, branchIds));
    const [customerCount, receivableRow] = await Promise.all([
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(customers)
        .where(and(...customerConds)),
      db
        .select({
          USD: sql<number>`coalesce(sum(${customers.creditUsdMinor}), 0)::bigint`,
          CDF: sql<number>`coalesce(sum(${customers.creditCdfMinor}), 0)::bigint`,
          legacyUndenominated: sql<number>`coalesce(sum(${customers.creditMinor}), 0)::bigint`,
        })
        .from(customers)
        .where(and(...customerConds)),
    ]);

    // ---- Valeur du stock (qty × coût d'achat par devise) -----------------
    const stockValueRow = await db.execute(sql`
      select
        -- 0022: stock is in BASE units; cost is per SALE unit (= unit_factor base units).
        coalesce(round(sum(case when p.cost_usd_minor is not null then bs.qty * p.cost_usd_minor::numeric / p.unit_factor else 0 end)), 0)::bigint as usd,
        coalesce(round(sum(case when p.cost_cdf_minor is not null then bs.qty * p.cost_cdf_minor::numeric / p.unit_factor else 0 end)), 0)::bigint as cdf
      -- Same projection as the branch_stock view, computed from the ledger
      -- itself: the runtime role may lack SELECT on the VIEW in production
      -- (PG-42501 on Rapports) while it always reads stock_movements.
      from (
        select m.product_id, sum(m.qty_delta) as qty
        from stock_movements m
        where m.org_id = ${orgId}
          ${branchIds ? sql`and m.branch_id in (${sql.join(branchIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``}
        group by m.branch_id, m.product_id
      ) bs
      join products p on p.id = bs.product_id
    `);
    const stockValueResult = stockValueRow.rows[0] as { usd?: number; cdf?: number } | undefined;
    const stockValue = { USD: toNum(stockValueResult?.usd), CDF: toNum(stockValueResult?.cdf) };

    // ---- Performance par boutique (CA + ventes) --------------------------
    const branchRows = await db
      .select({
        branchId: branches.id,
        name: branches.name,
        currency: sales.currency,
        revenue: sql<number>`sum(${sales.totalMinor} - ${sales.discountMinor})::bigint`,
        count: sql<number>`count(*)::int`,
      })
      .from(sales)
      .innerJoin(branches, eq(sales.branchId, branches.id))
      .where(and(
        eq(sales.orgId, orgId),
        eq(sales.status, "completed"),
        ...(bounds.start ? [gte(sales.createdAt, bounds.start)] : []),
        ...(branchIds ? [inArray(sales.branchId, branchIds)] : []),
      ))
      .groupBy(branches.id, branches.name, sales.currency)
      .orderBy(desc(sql`sum(${sales.totalMinor} - ${sales.discountMinor})`));

    // ---- Performance par vendeur (CA, ventes, annulations) ---------------
    const sellerRows = await db
      .select({
        sellerName: sales.sellerName,
        currency: sales.currency,
        revenue: sql<number>`sum(case when ${sales.status} = 'completed' then ${sales.totalMinor} - ${sales.discountMinor} else 0 end)::bigint`,
        count: sql<number>`sum(case when ${sales.status} = 'completed' then 1 else 0 end)::int`,
        voided: sql<number>`sum(case when ${sales.status} = 'voided' then 1 else 0 end)::int`,
        refunded: sql<number>`sum(case when ${sales.status} = 'refunded' then 1 else 0 end)::int`,
      })
      .from(sales)
      .where(and(
        eq(sales.orgId, orgId),
        ...(bounds.start ? [gte(sales.createdAt, bounds.start)] : []),
        ...(branchIds ? [inArray(sales.branchId, branchIds)] : []),
      ))
      .groupBy(sales.sellerName, sales.currency)
      .orderBy(desc(sql`sum(case when ${sales.status} = 'completed' then ${sales.totalMinor} - ${sales.discountMinor} else 0 end)`));

    return {
      period,
      branchId,
      revenue: selected.revenue,
      salesCount: selected.count,
      avgBasket:
        selected.count > 0
          ? {
              USD: selected.countByCurrency.USD > 0 ? Math.round(selected.revenue.USD / selected.countByCurrency.USD) : 0,
              CDF: selected.countByCurrency.CDF > 0 ? Math.round(selected.revenue.CDF / selected.countByCurrency.CDF) : 0,
              total: selected.countByCurrency.USD > 0 && selected.countByCurrency.CDF > 0
                ? null
                : selected.revenue.total == null ? null : Math.round(selected.revenue.total / selected.count),
            }
          : { USD: 0, CDF: 0, total: 0 },
      customersCount: toNum(customerCount[0]?.n),
      grossProfit: profitBuckets,
      marginPct,
      expenses: expensesTotal,
      stockValue,
      receivables: {
        USD: toNum(receivableRow[0]?.USD),
        CDF: toNum(receivableRow[0]?.CDF),
        legacyUndenominated: toNum(receivableRow[0]?.legacyUndenominated),
      },
      topProducts,
      flopProducts,
      branches: branchRows.map((b) => ({
        branchId: b.branchId,
        name: b.name,
        currency: b.currency,
        revenue: toNum(b.revenue),
        count: toNum(b.count),
      })),
      sellers: sellerRows
        .filter((s) => s.sellerName)
        .map((s) => ({
          sellerName: s.sellerName,
          currency: s.currency,
          revenue: toNum(s.revenue),
          count: toNum(s.count),
          voided: toNum(s.voided),
          refunded: toNum(s.refunded),
        })),
      caByPeriod: {
        day: day.revenue,
        week: week.revenue,
        month: month.revenue,
        year: year.revenue,
        all: all.revenue,
      },
    };
  });
}
