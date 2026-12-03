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
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { withTenantDb } from "../db/tenant";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";
import { sales, salesItems, customers } from "../db/schema/sales";
import { products } from "../db/schema/catalog";
import { branches } from "../db/schema/org";
import { expenses } from "../db/schema/sections";

/** Périodes supportées par le tableau de bord. */
export const REPORT_PERIODS = ["day", "week", "month", "year", "all"] as const;
export type ReportPeriod = (typeof REPORT_PERIODS)[number];

interface PeriodBounds {
  /** Instant de début (00:00) ou null = toutes les ventes. */
  start: Date | null;
}

/**
 * Borne de début d'une période, en heure locales du serveur (zone UTC du
 * runtime, cohérent avec la façon dont les ventes sont horodatées).
 * - day   : aujourd'hui à 00:00
 * - week  : lundi de la semaine courante à 00:00
 * - month : 1er du mois à 00:00
 * - year  : 1er janvier à 00:00
 * - all   : null (pas de filtrage temporel)
 */
function periodBounds(period: ReportPeriod): PeriodBounds {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (period === "day") return { start };
  if (period === "week") {
    const day = start.getDay(); // 0 = dimanche
    const diff = day === 0 ? -6 : 1 - day; // revenir au lundi
    start.setDate(start.getDate() + diff);
    return { start };
  }
  if (period === "month") {
    start.setDate(1);
    return { start };
  }
  if (period === "year") {
    start.setMonth(0, 1);
    return { start };
  }
  return { start: null };
}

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
  const out: { USD: number; CDF: number; total: number } = { USD: 0, CDF: 0, total: 0 };
  for (const r of rows) {
    const amt = toNum(r.amount);
    if (r.currency === "USD") out.USD += amt;
    else if (r.currency === "CDF") out.CDF += amt;
    out.total += amt;
  }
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
  branchId: string | null,
): Promise<{ revenue: { USD: number; CDF: number; total: number }; count: number }> {
  const conditions = [
    eq(sales.orgId, orgId),
    eq(sales.status, "completed"),
    ...(start ? [gte(sales.createdAt, start)] : []),
    ...(branchId ? [eq(sales.branchId, branchId)] : []),
  ];
  const rows = await db
    .select({
      currency: sales.currency,
      amount: sql<number>`sum(${sales.totalMinor})::bigint`,
      count: sql<number>`count(*)::int`,
    })
    .from(sales)
    .where(and(...conditions))
    .groupBy(sales.currency);
  let count = 0;
  for (const r of rows) count += toNum(r.count);
  return { revenue: bucketByCurrency(rows), count };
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
    await authorize(db, { userId, permission: "reports.view" });
    const bounds = periodBounds(period);

    // ---- CA par période (jour / semaine / mois / année / total) ----------
    const dayBounds = periodBounds("day");
    const weekBounds = periodBounds("week");
    const monthBounds = periodBounds("month");
    const yearBounds = periodBounds("year");
    const [day, week, month, year, all] = await Promise.all([
      caForPeriod(db, orgId, dayBounds.start, branchId),
      caForPeriod(db, orgId, weekBounds.start, branchId),
      caForPeriod(db, orgId, monthBounds.start, branchId),
      caForPeriod(db, orgId, yearBounds.start, branchId),
      caForPeriod(db, orgId, null, branchId),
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
      ...(branchId ? [eq(sales.branchId, branchId)] : []),
    ];
    const productRows = await db
      .select({
        productId: salesItems.productId,
        name: salesItems.name,
        currency: sales.currency,
        qty: sql<number>`sum(${salesItems.qty})::int`,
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

    // ---- Bénéfice brut + marge (coût dans la devise de la vente) --------
    // Un produit sans coût d'achat dans la devise de la vente contribue un
    // bénéfice de 0 (comme computeMargin : on ne fabrique pas un chiffre).
    const profitRows = await db
      .select({
        currency: sales.currency,
        revenue: sql<number>`sum(${salesItems.totalMinor})::bigint`,
        cost: sql<number>`sum(
          case
            when (${sales.currency} = 'USD' and ${products.costUsdMinor} is not null)
              or (${sales.currency} = 'CDF' and ${products.costCdfMinor} is not null)
            then ${salesItems.qty} * (case when ${sales.currency} = 'USD' then ${products.costUsdMinor} else ${products.costCdfMinor} end)
            else 0
          end
        )::bigint`,
      })
      .from(salesItems)
      .innerJoin(sales, eq(salesItems.saleId, sales.id))
      .innerJoin(products, eq(salesItems.productId, products.id))
      .where(and(...productConds))
      .groupBy(sales.currency);
    const profitBuckets = bucketByCurrency(profitRows.map((r) => ({
      currency: r.currency,
      amount: toNum(r.revenue) - toNum(r.cost),
    })));
    const marginPct = {
      USD: selected.revenue.USD > 0
        ? Math.round((profitBuckets.USD * 1000) / selected.revenue.USD) / 10
        : null,
      CDF: selected.revenue.CDF > 0
        ? Math.round((profitBuckets.CDF * 1000) / selected.revenue.CDF) / 10
        : null,
    };

    // ---- Dépenses (sorties d'argent hors caisse) -------------------------
    const expenseConds = [eq(expenses.orgId, orgId)];
    if (branchId) expenseConds.push(eq(expenses.branchId, branchId));
    const expenseRows = await db
      .select({ currency: expenses.currency, amount: sql<number>`sum(${expenses.amountMinor})::bigint` })
      .from(expenses)
      .where(and(...expenseConds))
      .groupBy(expenses.currency);
    const expensesTotal = bucketByCurrency(expenseRows);

    // ---- Clients + créances ---------------------------------------------
    const customerConds = [eq(customers.orgId, orgId)];
    if (branchId) customerConds.push(eq(customers.branchId, branchId));
    const [customerCount, receivableRow] = await Promise.all([
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(customers)
        .where(and(...customerConds)),
      db
        .select({ total: sql<number>`coalesce(sum(${customers.creditMinor}), 0)::bigint` })
        .from(customers)
        .where(and(...customerConds)),
    ]);

    // ---- Valeur du stock (qty × coût d'achat par devise) -----------------
    const stockValueRow = await db.execute(sql`
      select
        coalesce(sum(case when p.cost_usd_minor is not null then bs.qty * p.cost_usd_minor else 0 end), 0)::bigint as usd,
        coalesce(sum(case when p.cost_cdf_minor is not null then bs.qty * p.cost_cdf_minor else 0 end), 0)::bigint as cdf
      from branch_stock bs
      join products p on p.id = bs.product_id
      where bs.org_id = ${orgId}
    `);
    const stockValueResult = stockValueRow.rows[0] as { usd?: number; cdf?: number } | undefined;
    const stockValue = { USD: toNum(stockValueResult?.usd), CDF: toNum(stockValueResult?.cdf) };

    // ---- Performance par boutique (CA + ventes) --------------------------
    const branchRows = await db
      .select({
        branchId: branches.id,
        name: branches.name,
        currency: sales.currency,
        revenue: sql<number>`sum(${sales.totalMinor})::bigint`,
        count: sql<number>`count(*)::int`,
      })
      .from(sales)
      .innerJoin(branches, eq(sales.branchId, branches.id))
      .where(and(
        eq(sales.orgId, orgId),
        eq(sales.status, "completed"),
        ...(bounds.start ? [gte(sales.createdAt, bounds.start)] : []),
      ))
      .groupBy(branches.id, branches.name, sales.currency)
      .orderBy(desc(sql`sum(${sales.totalMinor})`));

    // ---- Performance par vendeur (CA, ventes, annulations) ---------------
    const sellerRows = await db
      .select({
        sellerName: sales.sellerName,
        currency: sales.currency,
        revenue: sql<number>`sum(${sales.totalMinor})::bigint`,
        count: sql<number>`count(*)::int`,
        voided: sql<number>`sum(case when ${sales.status} = 'voided' then 1 else 0 end)::int`,
        refunded: sql<number>`sum(case when ${sales.status} = 'refunded' then 1 else 0 end)::int`,
      })
      .from(sales)
      .where(and(
        eq(sales.orgId, orgId),
        eq(sales.status, "completed"),
        ...(bounds.start ? [gte(sales.createdAt, bounds.start)] : []),
        ...(branchId ? [eq(sales.branchId, branchId)] : []),
      ))
      .groupBy(sales.sellerName, sales.currency)
      .orderBy(desc(sql`sum(${sales.totalMinor})`));

    return {
      period,
      branchId,
      revenue: selected.revenue,
      salesCount: selected.count,
      avgBasket:
        selected.count > 0
          ? {
              USD: Math.round(selected.revenue.USD / selected.count),
              CDF: Math.round(selected.revenue.CDF / selected.count),
              total: Math.round(selected.revenue.total / selected.count),
            }
          : { USD: 0, CDF: 0, total: 0 },
      customersCount: toNum(customerCount[0]?.n),
      grossProfit: profitBuckets,
      marginPct,
      expenses: expensesTotal,
      stockValue,
      receivables: toNum(receivableRow[0]?.total),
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
