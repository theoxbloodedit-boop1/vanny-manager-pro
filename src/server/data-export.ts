/**
 * B3 (launch audit) — « Exporter mes données (Excel) ».
 *
 * One .xlsx file, the same scope as the Rapports screen:
 *   Résumé · Tickets · Lignes de vente · Stock · Dépenses
 *   + (whole company only: owner/admin) Produits (with costs) · Clients.
 *
 * Rules:
 *   - gated by `reports.view` through `authorizeBranchScope` (a branch
 *     manager exports ONLY his branches; branch_id tampering → 403);
 *   - tenant isolation by RLS (withTenantDb) like every read;
 *   - USD and FC are NEVER added together: every amount sits in its own
 *     currency column (ADR-0005), so a SUM in Excel stays meaningful;
 *   - allowed while the subscription is read-only (the access gate already
 *     tells people they can « consulter et exporter »);
 *   - bounded: newest MAX_ROWS rows per sheet (the response must stay small
 *     for phones and serverless limits) — the Résumé says when it is cut.
 */
import { and, desc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { withTenantDb } from "../db/tenant";
import { branches, organizations } from "../db/schema/org";
import { activities, categories, productPrices, productVariants, products } from "../db/schema/catalog";
import { customers, sales, salesItems } from "../db/schema/sales";
import { expenses } from "../db/schema/sections";
import { calendarPeriodStart } from "../lib/calendar";
import { fromMinor, isCurrency } from "../lib/money";
import { requireActiveOrg } from "./members";
import { AuthorizationError, authorizeBranchScope } from "./rbac/authorize";
import { listStock } from "./inventory";
import { buildXlsx, type CellValue, type Sheet } from "./xlsx";
import { REPORT_PERIODS, type ReportPeriod } from "./reports";

export const MAX_EXPORT_ROWS = 20_000;

const PERIOD_LABEL: Record<ReportPeriod, string> = {
  day: "Aujourd’hui",
  week: "Cette semaine",
  month: "Ce mois",
  year: "Cette année",
  all: "Tout l’historique",
};

const STATUS_LABEL: Record<string, string> = {
  completed: "Payée",
  voided: "Annulée",
  refunded: "Remboursée",
};

const PAYMENT_LABEL: Record<string, string> = {
  cash: "Espèces",
  card: "Carte / Mobile money",
  mobile_money: "Mobile money",
  credit: "Crédit client",
  transfer: "Virement",
};

/** minor → major for a currency, or null when the currency is not this column's. */
function amountIn(currency: string, wanted: "USD" | "CDF", minor: number | null | undefined): number | null {
  if (minor === null || minor === undefined || currency !== wanted) return null;
  return fromMinor(minor, wanted);
}

function major(currency: "USD" | "CDF", minor: number | null | undefined): number | null {
  return minor === null || minor === undefined ? null : fromMinor(minor, currency);
}

/** Legacy default unit code (column default "piece") → the French word. */
function unitText(u: string | null | undefined): string | null {
  if (!u) return null;
  return u === "piece" ? "pièce" : u;
}

/** Short ticket number shown to people (last 8 chars of the UUIDv7). */
export function ticketNumber(id: string): string {
  return id.replace(/-/g, "").slice(-8).toUpperCase();
}

function slugPart(s: string): string {
  return (
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "export"
  );
}

export interface ExportFile {
  fileName: string;
  body: Buffer;
}

export async function exportReportWorkbook(headers: Headers, query: URLSearchParams): Promise<ExportFile> {
  const { userId, orgId } = await requireActiveOrg(headers);
  const rawPeriod = (query.get("period") ?? "month").toLowerCase();
  const period: ReportPeriod = (REPORT_PERIODS as readonly string[]).includes(rawPeriod)
    ? (rawPeriod as ReportPeriod)
    : "month";
  const branchId = query.get("branchId") || null;

  const collected = await withTenantDb(orgId, async (db) => {
    const scope = await authorizeBranchScope(db, { userId, permission: "reports.view", branchId });
    const branchIds = scope.branchIds;

    const [org] = await db
      .select({ name: organizations.name, slug: organizations.slug, timezone: organizations.timezone })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    const timeZone = org?.timezone ?? "Africa/Kinshasa";
    const start = calendarPeriodStart(period, timeZone);

    const branchRows = await db.select({ id: branches.id, name: branches.name }).from(branches);
    const branchName = new Map(branchRows.map((b) => [b.id, b.name]));
    // RLS only shows this company's branches: an id from elsewhere (or a
    // deleted one) gets a clear refusal instead of an empty "?" file.
    if (branchIds?.some((id) => !branchName.has(id))) {
      throw new AuthorizationError("NO_BRANCH_ACCESS", "Succursale inconnue.");
    }
    const scopeLabel = branchIds
      ? branchIds.map((id) => branchName.get(id) ?? "?").join(", ")
      : "Toutes les succursales";

    // ---- Tickets ---------------------------------------------------------
    const saleConds: SQL[] = [eq(sales.orgId, orgId)];
    if (start) saleConds.push(gte(sales.createdAt, start));
    if (branchIds) saleConds.push(inArray(sales.branchId, branchIds));
    const saleRows = await db
      .select({
        id: sales.id,
        createdAt: sales.createdAt,
        branchId: sales.branchId,
        sellerName: sales.sellerName,
        customerName: customers.name,
        totalMinor: sales.totalMinor,
        discountMinor: sales.discountMinor,
        currency: sales.currency,
        paymentMethod: sales.paymentMethod,
        status: sales.status,
        promotionName: sales.promotionName,
      })
      .from(sales)
      .leftJoin(customers, eq(customers.id, sales.customerId))
      .where(and(...saleConds))
      .orderBy(desc(sales.createdAt))
      .limit(MAX_EXPORT_ROWS + 1);

    // ---- Lines -------------------------------------------------------------
    const lineRows = await db
      .select({
        saleId: sales.id,
        createdAt: sales.createdAt,
        branchId: sales.branchId,
        status: sales.status,
        currency: sales.currency,
        name: salesItems.name,
        qty: salesItems.qty,
        qtyDecimal: salesItems.qtyDecimal,
        unitLabel: salesItems.unitLabel,
        unitPriceMinor: salesItems.unitPriceMinor,
        totalMinor: salesItems.totalMinor,
      })
      .from(salesItems)
      .innerJoin(sales, eq(salesItems.saleId, sales.id))
      .where(and(...saleConds))
      .orderBy(desc(sales.createdAt))
      .limit(MAX_EXPORT_ROWS + 1);

    // ---- Totals (exact, not limited by the row cap) ------------------------
    const totals = await db
      .select({
        currency: sales.currency,
        status: sales.status,
        amount: sql<string>`sum(${sales.totalMinor} - ${sales.discountMinor})::bigint`,
        count: sql<number>`count(*)::int`,
      })
      .from(sales)
      .where(and(...saleConds))
      .groupBy(sales.currency, sales.status);

    // ---- Expenses ------------------------------------------------------------
    const expConds: SQL[] = [eq(expenses.orgId, orgId)];
    if (start) expConds.push(gte(expenses.createdAt, start));
    if (branchIds) expConds.push(inArray(expenses.branchId, branchIds));
    const expenseRows = await db
      .select({
        createdAt: expenses.createdAt,
        branchId: expenses.branchId,
        category: expenses.category,
        label: expenses.label,
        amountMinor: expenses.amountMinor,
        currency: expenses.currency,
        note: expenses.note,
      })
      .from(expenses)
      .where(and(...expConds))
      .orderBy(desc(expenses.createdAt))
      .limit(MAX_EXPORT_ROWS + 1);
    const expenseTotals = await db
      .select({ currency: expenses.currency, amount: sql<string>`sum(${expenses.amountMinor})::bigint` })
      .from(expenses)
      .where(and(...expConds))
      .groupBy(expenses.currency);

    // ---- Whole-company sheets (owner / admin) ---------------------------------
    let productSheetRows: CellValue[][] | null = null;
    let customerSheetRows: CellValue[][] | null = null;
    if (scope.orgWide) {
      const prodRows = await db
        .select({
          id: products.id,
          name: products.name,
          sku: products.sku,
          barcode: products.barcode,
          unit: products.unit,
          isActive: products.isActive,
          costUsdMinor: products.costUsdMinor,
          costCdfMinor: products.costCdfMinor,
          category: categories.name,
          activity: activities.name,
        })
        .from(products)
        .leftJoin(categories, eq(categories.id, products.categoryId))
        .leftJoin(activities, eq(activities.id, products.activityId))
        .orderBy(products.name)
        .limit(MAX_EXPORT_ROWS);
      const priceRows = await db
        .select({ productId: productPrices.productId, currency: productPrices.currency, amountMinor: productPrices.amountMinor })
        .from(productPrices);
      const price = new Map(priceRows.map((p) => [`${p.productId}:${p.currency}`, p.amountMinor]));
      const variantRows = await db
        .select({
          productId: productVariants.productId,
          name: productVariants.name,
          sku: productVariants.sku,
          barcode: productVariants.barcode,
          priceUsdMinor: productVariants.priceUsdMinor,
          priceCdfMinor: productVariants.priceCdfMinor,
          costUsdMinor: productVariants.costUsdMinor,
          costCdfMinor: productVariants.costCdfMinor,
        })
        .from(productVariants)
        .orderBy(productVariants.name);
      const variantsBy = new Map<string, typeof variantRows>();
      for (const v of variantRows) {
        const list = variantsBy.get(v.productId) ?? [];
        list.push(v);
        variantsBy.set(v.productId, list);
      }
      productSheetRows = [];
      for (const p of prodRows) {
        const usd = price.get(`${p.id}:USD`);
        const cdf = price.get(`${p.id}:CDF`);
        productSheetRows.push([
          p.name, null, p.activity, p.category, p.sku, p.barcode, unitText(p.unit),
          major("USD", usd), major("CDF", cdf), major("USD", p.costUsdMinor), major("CDF", p.costCdfMinor),
          p.isActive ? "Oui" : "Non",
        ]);
        for (const v of variantsBy.get(p.id) ?? []) {
          productSheetRows.push([
            p.name, v.name, p.activity, p.category, v.sku ?? p.sku, v.barcode, unitText(p.unit),
            major("USD", v.priceUsdMinor ?? usd), major("CDF", v.priceCdfMinor ?? cdf),
            major("USD", v.costUsdMinor ?? p.costUsdMinor), major("CDF", v.costCdfMinor ?? p.costCdfMinor),
            p.isActive ? "Oui" : "Non",
          ]);
        }
      }
      const custRows = await db
        .select({
          name: customers.name,
          phone: customers.phone,
          creditUsdMinor: customers.creditUsdMinor,
          creditCdfMinor: customers.creditCdfMinor,
          note: customers.note,
          createdAt: customers.createdAt,
          branchId: customers.branchId,
        })
        .from(customers)
        .orderBy(customers.name)
        .limit(MAX_EXPORT_ROWS);
      customerSheetRows = custRows.map((c) => [
        c.name, c.phone, c.branchId ? branchName.get(c.branchId) ?? "—" : "Toutes",
        major("USD", c.creditUsdMinor) || null, major("CDF", c.creditCdfMinor) || null, c.note, c.createdAt,
      ]);
    }

    return {
      org, timeZone, scopeLabel, branchName, branchIds, saleRows, lineRows, totals, expenseRows, expenseTotals,
      productSheetRows, customerSheetRows, orgWide: scope.orgWide,
    };
  });

  // ---- Stock (its own permission: inventory.view) ------------------------------
  let stockRows: CellValue[][] | null = null;
  try {
    const sq = new URLSearchParams();
    if (branchId) sq.set("branchId", branchId);
    // Stock has its own permission (inventory.view); keep the sheet inside
    // the REPORT scope so the whole file describes the same branches.
    const reportBranches = collected.branchIds ? new Set(collected.branchIds) : null;
    const stock = (await listStock(headers, sq)).filter((s) => !reportBranches || reportBranches.has(s.branchId));
    stockRows = stock.map((s) => [
      s.branchName, s.productName, s.sku, s.qty, unitText(s.unit),
      s.lowStockThreshold, s.lowStock ? "Oui" : "", s.unusableQtyBase > 0 ? s.unusableQtyBase : null,
    ]);
  } catch (e) {
    if (!(e instanceof AuthorizationError)) throw e;
  }

  const c = collected;
  const cut = (n: number) => n > MAX_EXPORT_ROWS;
  const notes: string[] = [];
  if (cut(c.saleRows.length) || cut(c.lineRows.length) || cut(c.expenseRows.length)) {
    notes.push(`Fichier limité aux ${MAX_EXPORT_ROWS.toLocaleString("fr-FR")} dernières lignes par feuille : choisissez une période plus courte pour tout avoir.`);
  }

  const paid = (cur: "USD" | "CDF") =>
    c.totals.filter((t) => t.currency === cur && t.status === "completed").reduce((a, t) => a + Number(t.amount ?? 0), 0);
  const paidCount = c.totals.filter((t) => t.status === "completed").reduce((a, t) => a + Number(t.count), 0);
  const cancelled = c.totals.filter((t) => t.status !== "completed").reduce((a, t) => a + Number(t.count), 0);
  const expTotal = (cur: "USD" | "CDF") =>
    c.expenseTotals.filter((t) => t.currency === cur).reduce((a, t) => a + Number(t.amount ?? 0), 0);

  const generatedAt = new Date();
  const sheets: Sheet[] = [];
  sheets.push({
    name: "Résumé",
    columns: [{ header: "Élément", width: 34 }, { header: "Valeur", width: 44 }],
    rows: [
      ["Entreprise", c.org?.name ?? ""],
      ["Période", PERIOD_LABEL[period]],
      ["Succursales", c.scopeLabel],
      ["Fichier créé le", generatedAt],
      ["Ventes payées (nombre)", paidCount],
      ["Chiffre d’affaires USD (ventes payées, après remises)", fromMinor(paid("USD"), "USD")],
      ["Chiffre d’affaires FC (ventes payées, après remises)", fromMinor(paid("CDF"), "CDF")],
      ["Ventes annulées ou remboursées (nombre)", cancelled],
      ["Dépenses USD", fromMinor(expTotal("USD"), "USD")],
      ["Dépenses FC", fromMinor(expTotal("CDF"), "CDF")],
      ["Important", "Les dollars (USD) et les francs (FC) ne sont jamais additionnés : chaque monnaie a sa colonne."],
      ...notes.map((n): CellValue[] => ["Attention", n]),
    ],
  });

  sheets.push({
    name: "Tickets",
    columns: [
      { header: "Date", type: "date", width: 17 },
      { header: "Succursale", width: 20 },
      { header: "Ticket", width: 11 },
      { header: "Vendeur", width: 18 },
      { header: "Client", width: 20 },
      { header: "Paiement", width: 18 },
      { header: "Statut", width: 12 },
      { header: "Total USD", type: "money2", width: 12 },
      { header: "Remise USD", type: "money2", width: 12 },
      { header: "Payé USD", type: "money2", width: 12 },
      { header: "Total FC", type: "money0", width: 13 },
      { header: "Remise FC", type: "money0", width: 12 },
      { header: "Payé FC", type: "money0", width: 13 },
      { header: "Promotion", width: 16 },
    ],
    rows: c.saleRows.slice(0, MAX_EXPORT_ROWS).map((s) => {
      const cur = isCurrency(s.currency) ? s.currency : "USD";
      // A cancelled / refunded ticket brought no money in: "Payé" stays empty.
      const paidMinor = s.status === "completed" ? s.totalMinor - s.discountMinor : null;
      return [
        s.createdAt, c.branchName.get(s.branchId) ?? "—", ticketNumber(s.id), s.sellerName, s.customerName,
        PAYMENT_LABEL[s.paymentMethod] ?? s.paymentMethod, STATUS_LABEL[s.status] ?? s.status,
        amountIn(cur, "USD", s.totalMinor), amountIn(cur, "USD", s.discountMinor || null), amountIn(cur, "USD", paidMinor),
        amountIn(cur, "CDF", s.totalMinor), amountIn(cur, "CDF", s.discountMinor || null), amountIn(cur, "CDF", paidMinor),
        s.promotionName,
      ];
    }),
  });

  sheets.push({
    name: "Lignes de vente",
    columns: [
      { header: "Date", type: "date", width: 17 },
      { header: "Succursale", width: 20 },
      { header: "Ticket", width: 11 },
      { header: "Statut", width: 12 },
      { header: "Article", width: 30 },
      { header: "Quantité", type: "number", width: 10 },
      { header: "Unité", width: 10 },
      { header: "Prix unitaire USD", type: "money2", width: 14 },
      { header: "Total USD", type: "money2", width: 12 },
      { header: "Prix unitaire FC", type: "money0", width: 14 },
      { header: "Total FC", type: "money0", width: 13 },
    ],
    rows: c.lineRows.slice(0, MAX_EXPORT_ROWS).map((l) => {
      const cur = isCurrency(l.currency) ? l.currency : "USD";
      const qty = l.qtyDecimal !== null && l.qtyDecimal !== undefined ? Number(l.qtyDecimal) : l.qty;
      return [
        l.createdAt, c.branchName.get(l.branchId) ?? "—", ticketNumber(l.saleId), STATUS_LABEL[l.status] ?? l.status,
        l.name, qty, unitText(l.unitLabel),
        amountIn(cur, "USD", l.unitPriceMinor), amountIn(cur, "USD", l.totalMinor),
        amountIn(cur, "CDF", l.unitPriceMinor), amountIn(cur, "CDF", l.totalMinor),
      ];
    }),
  });

  if (stockRows) {
    sheets.push({
      name: "Stock",
      columns: [
        { header: "Succursale", width: 20 },
        { header: "Article", width: 32 },
        { header: "Référence", width: 14 },
        { header: "Quantité", type: "number", width: 10 },
        { header: "Unité", width: 10 },
        { header: "Seuil d’alerte", type: "number", width: 13 },
        { header: "Stock bas", width: 10 },
        { header: "Périmé / bloqué", type: "number", width: 14 },
      ],
      rows: stockRows,
    });
  }

  sheets.push({
    name: "Dépenses",
    columns: [
      { header: "Date", type: "date", width: 17 },
      { header: "Succursale", width: 20 },
      { header: "Catégorie", width: 16 },
      { header: "Libellé", width: 30 },
      { header: "Montant USD", type: "money2", width: 13 },
      { header: "Montant FC", type: "money0", width: 13 },
      { header: "Note", width: 30 },
    ],
    rows: c.expenseRows.slice(0, MAX_EXPORT_ROWS).map((e) => {
      const cur = isCurrency(e.currency) ? e.currency : "USD";
      return [
        e.createdAt, e.branchId ? c.branchName.get(e.branchId) ?? "—" : "Toutes", e.category, e.label,
        amountIn(cur, "USD", e.amountMinor), amountIn(cur, "CDF", e.amountMinor), e.note,
      ];
    }),
  });

  if (c.productSheetRows) {
    sheets.push({
      name: "Produits",
      columns: [
        { header: "Produit", width: 28 },
        { header: "Variante / taille", width: 16 },
        { header: "Activité", width: 16 },
        { header: "Catégorie", width: 16 },
        { header: "Référence", width: 14 },
        { header: "Code-barres", width: 16 },
        { header: "Unité", width: 10 },
        { header: "Prix USD", type: "money2", width: 11 },
        { header: "Prix FC", type: "money0", width: 12 },
        { header: "Coût USD", type: "money2", width: 11 },
        { header: "Coût FC", type: "money0", width: 12 },
        { header: "Actif", width: 7 },
      ],
      rows: c.productSheetRows,
    });
  }
  if (c.customerSheetRows) {
    sheets.push({
      name: "Clients",
      columns: [
        { header: "Client", width: 24 },
        { header: "Téléphone", width: 16 },
        { header: "Succursale", width: 18 },
        { header: "Crédit dû USD", type: "money2", width: 13 },
        { header: "Crédit dû FC", type: "money0", width: 13 },
        { header: "Note", width: 30 },
        { header: "Client depuis", type: "date", width: 17 },
      ],
      rows: c.customerSheetRows,
    });
  }

  const day = new Intl.DateTimeFormat("en-CA", { timeZone: c.timeZone }).format(generatedAt);
  return {
    fileName: `VANNY-${slugPart(c.org?.slug ?? c.org?.name ?? "export")}-${period}-${day}.xlsx`,
    body: buildXlsx(sheets, { timeZone: c.timeZone }),
  };
}
