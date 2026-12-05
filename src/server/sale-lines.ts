/**
 * 0022 — Sale line resolution for the multi-activity catalogue.
 *
 * The shared sales path contains NO sector conditional (ADR-0009): it looks at
 * the ITEM TYPE only:
 *   - simple / legacy → product-level stock (exactly as before 0022)
 *   - variant         → the sold variant's own stock
 *   - batch           → FEFO allocation over valid lots (expired/blocked never sold)
 *   - recipe          → no own stock; consumes its components if the owner enabled it
 *   - service         → never any stock movement
 *
 * Quantities are exact: typed quantity (≤ 3 decimals) × factor (sale unit or
 * packaging, in base units) must be a whole number of base units.
 * The server — not the browser — decides the standard price; anything else is
 * a price override (owner permission, checked by the caller).
 */
import { and, eq, sql } from "drizzle-orm";
import type { TenantDb } from "../db/tenant";
import {
  branchProductSettings,
  productPrices,
  products,
  recipeComponents,
  stockMovements,
} from "../db/schema/catalog";
import { isWholeMilli, lineTotalMinor, milliToBase, toMilli } from "../lib/catalog-units";
import { ApiError } from "./errors";
import { currentQty, lockProduct } from "./inventory";
import {
  allocateFefo,
  assertPackagingOf,
  assertVariantOf,
  loadStockProduct,
  scopedQty,
  type StockProduct,
} from "./stock-scope";

export interface SaleItemInput {
  productId?: string | undefined;
  variantId?: string | undefined;
  packagingId?: string | undefined;
  name: string;
  qty: number | string;
  unitPriceMinor: number;
}

export interface ResolvedLine {
  input: SaleItemInput;
  product: StockProduct | null;
  productId: string | null;
  variantId: string | null;
  packagingId: string | null;
  qtyMilli: number;
  /** Legacy integer column value (rounded for decimal lines). */
  qtyInt: number;
  /** "1.500" for decimal lines, null for whole quantities. */
  qtyDecimal: string | null;
  qtyBase: number | null;
  unitLabel: string | null;
  standardPrice: number | null;
  lineTotal: number;
  unitCost: number | null;
  lineCost: number | null;
}

export interface PlannedMovement {
  productId: string;
  variantId: string | null;
  batchId: string | null;
  type: "sale" | "consumption";
  qtyDelta: number;
  reason: string | null;
}

type Currency = "USD" | "CDF";

/** Validate quantities, variants, packagings; compute standard price, totals, costs. */
export async function resolveSaleLines(
  db: TenantDb,
  orgId: string,
  branchId: string,
  currency: Currency,
  items: SaleItemInput[],
): Promise<ResolvedLine[]> {
  const out: ResolvedLine[] = [];
  const productCache = new Map<string, StockProduct>();
  for (const item of items) {
    const qtyMilli = toMilli(item.qty);
    if (qtyMilli === null) {
      throw new ApiError(400, "INVALID_QTY", `Quantité invalide pour « ${item.name} » (3 décimales maximum).`);
    }
    if (item.variantId && !item.productId) {
      throw new ApiError(400, "INVALID_VARIANT", "Une variante doit être liée à un produit.");
    }
    if (!item.productId) {
      // Free-text line (no catalogue item): whole quantities only, always an override.
      if (!isWholeMilli(qtyMilli)) throw new ApiError(400, "INVALID_QTY", "Quantité entière attendue pour une ligne libre.");
      out.push({
        input: item, product: null, productId: null, variantId: null, packagingId: null,
        qtyMilli, qtyInt: qtyMilli / 1000, qtyDecimal: null, qtyBase: null, unitLabel: null,
        standardPrice: null, lineTotal: lineTotalMinor(qtyMilli, item.unitPriceMinor),
        unitCost: null, lineCost: null,
      });
      continue;
    }

    let product = productCache.get(item.productId);
    if (!product) {
      product = await loadStockProduct(db, orgId, item.productId);
      productCache.set(item.productId, product);
    }
    const variant = item.variantId ? await assertVariantOf(db, orgId, product.id, item.variantId) : null;
    if (product.itemType === "variant" && !variant) {
      throw new ApiError(400, "VARIANT_REQUIRED", `Choisissez la variante de « ${product.name} » (taille, couleur…).`);
    }
    const packaging = item.packagingId ? await assertPackagingOf(db, orgId, product.id, item.packagingId) : null;
    if (packaging && !packaging.canSell) {
      throw new ApiError(400, "PACKAGING_NOT_SELLABLE", `Le conditionnement « ${packaging.label} » n’est pas vendable à la caisse.`);
    }
    const factor = packaging ? packaging.factor : product.unitFactor;
    const qtyBase = milliToBase(qtyMilli, factor);
    if (qtyBase === null) {
      throw new ApiError(
        400,
        "INVALID_QTY",
        `Quantité trop précise pour « ${product.name} » (unité « ${packaging?.label ?? product.unit} »).`,
      );
    }

    // ---- Standard price: packaging → variant → branch → catalogue.
    let standardPrice: number | null;
    if (packaging) {
      standardPrice = currency === "USD" ? packaging.priceUsdMinor : packaging.priceCdfMinor;
    } else {
      const [base] = await db
        .select({ amountMinor: productPrices.amountMinor })
        .from(productPrices)
        .where(and(eq(productPrices.productId, product.id), eq(productPrices.orgId, orgId), eq(productPrices.currency, currency)))
        .limit(1);
      const [branchSetting] = await db
        .select({ usd: branchProductSettings.priceUsdMinor, cdf: branchProductSettings.priceCdfMinor })
        .from(branchProductSettings)
        .where(and(eq(branchProductSettings.branchId, branchId), eq(branchProductSettings.productId, product.id)))
        .limit(1);
      const variantPrice = variant ? (currency === "USD" ? variant.priceUsdMinor : variant.priceCdfMinor) : null;
      const branchPrice = branchSetting ? (currency === "USD" ? branchSetting.usd : branchSetting.cdf) : null;
      standardPrice = variantPrice ?? branchPrice ?? base?.amountMinor ?? null;
    }
    if (standardPrice == null) {
      throw new ApiError(400, "PRICE_MISSING", "Aucun prix standard n’est configuré pour cet article dans cette devise.");
    }

    // ---- Cost snapshot per SALE unit (or per packaging) in the sale currency.
    const productCost = currency === "USD" ? product.costUsdMinor : product.costCdfMinor;
    let unitCost: number | null;
    if (packaging) {
      const pkCost = currency === "USD" ? packaging.costUsdMinor : packaging.costCdfMinor;
      unitCost = pkCost ?? (productCost != null ? Math.round((productCost * packaging.factor) / product.unitFactor) : null);
    } else if (variant) {
      unitCost = (currency === "USD" ? variant.costUsdMinor : variant.costCdfMinor) ?? productCost;
    } else if (product.itemType === "recipe" && productCost == null) {
      unitCost = await theoreticalRecipeCost(db, product.id, currency);
    } else {
      unitCost = productCost;
    }

    out.push({
      input: item,
      product,
      productId: product.id,
      variantId: variant?.id ?? null,
      packagingId: packaging?.id ?? null,
      qtyMilli,
      qtyInt: isWholeMilli(qtyMilli) ? qtyMilli / 1000 : Math.max(1, Math.round(qtyMilli / 1000)),
      qtyDecimal: isWholeMilli(qtyMilli) ? null : (qtyMilli / 1000).toFixed(3),
      qtyBase,
      unitLabel: packaging?.label ?? product.unit,
      standardPrice: Number(standardPrice),
      lineTotal: lineTotalMinor(qtyMilli, item.unitPriceMinor),
      unitCost: unitCost ?? null,
      lineCost: unitCost == null ? null : lineTotalMinor(qtyMilli, unitCost),
    });
  }
  return out;
}

/** Σ component cost per base unit × qty — null when one component has no cost. */
async function theoreticalRecipeCost(db: TenantDb, productId: string, currency: Currency): Promise<number | null> {
  const comps = await db
    .select({
      qtyBase: recipeComponents.qtyBase,
      unitFactor: products.unitFactor,
      cost: currency === "USD" ? products.costUsdMinor : products.costCdfMinor,
    })
    .from(recipeComponents)
    .innerJoin(products, eq(products.id, recipeComponents.componentProductId))
    .where(eq(recipeComponents.productId, productId));
  if (comps.length === 0) return null;
  let total = 0;
  for (const c of comps) {
    if (c.cost == null) return null;
    total += (Number(c.cost) * c.qtyBase) / c.unitFactor;
  }
  return Math.round(total);
}

interface Demand {
  productId: string;
  name: string;
  scope: "product" | "variant" | "batch";
  variantId: string | null;
  qtyBase: number;
  type: "sale" | "consumption";
  reason: string | null;
}

/**
 * Lock every product touched (sorted → no deadlock), check stock in the right
 * scope, allocate lots FEFO, and return the concrete ledger movements.
 * Throws 409 INSUFFICIENT_STOCK before anything is written.
 */
export async function planStockMovements(
  db: TenantDb,
  orgId: string,
  branchId: string,
  lines: ResolvedLine[],
): Promise<PlannedMovement[]> {
  const demands: Demand[] = [];
  for (const line of lines) {
    const p = line.product;
    if (!p || line.qtyBase === null) continue;
    if (p.kind === "service") continue; // a service never moves stock
    if (p.itemType === "recipe") {
      if (!p.consumeRecipe) continue;
      const portions = line.qtyBase; // unitFactor 1 → whole portions
      const comps = await db
        .select({
          componentProductId: recipeComponents.componentProductId,
          componentVariantId: recipeComponents.componentVariantId,
          qtyBase: recipeComponents.qtyBase,
        })
        .from(recipeComponents)
        .where(eq(recipeComponents.productId, p.id));
      for (const c of comps) {
        const comp = await loadStockProduct(db, orgId, c.componentProductId);
        demands.push({
          productId: comp.id,
          name: comp.name,
          scope: comp.itemType === "variant" ? "variant" : comp.itemType === "batch" ? "batch" : "product",
          variantId: c.componentVariantId,
          qtyBase: c.qtyBase * portions,
          type: "consumption",
          reason: `recette : ${p.name} × ${portions}`,
        });
      }
      continue;
    }
    demands.push({
      productId: p.id,
      name: p.name,
      scope: p.itemType === "variant" ? "variant" : p.itemType === "batch" ? "batch" : "product",
      variantId: line.variantId,
      qtyBase: line.qtyBase,
      type: "sale",
      reason: null,
    });
  }
  if (demands.length === 0) return [];

  for (const pid of [...new Set(demands.map((d) => d.productId))].sort()) {
    await lockProduct(db, orgId, pid);
  }

  // Check aggregated requirements per scope.
  const groups = new Map<string, { demands: Demand[]; total: number }>();
  for (const d of demands) {
    const key =
      d.scope === "variant" ? `v:${d.productId}:${d.variantId}` : d.scope === "batch" ? `b:${d.productId}:${d.variantId ?? ""}` : `p:${d.productId}`;
    const g = groups.get(key) ?? { demands: [], total: 0 };
    g.demands.push(d);
    g.total += d.qtyBase;
    groups.set(key, g);
  }

  const movements: PlannedMovement[] = [];
  for (const g of groups.values()) {
    const first = g.demands[0]!;
    if (first.scope === "batch") {
      const slices = await allocateFefo(db, orgId, branchId, first.productId, g.total, first.name, first.variantId);
      // Distribute the FEFO slices back over the demands, in order.
      let si = 0;
      let sliceLeft = slices[0]?.qty ?? 0;
      for (const d of g.demands) {
        let need = d.qtyBase;
        while (need > 0) {
          const slice = slices[si]!;
          const take = Math.min(need, sliceLeft);
          movements.push({ productId: d.productId, variantId: d.variantId, batchId: slice.batchId, type: d.type, qtyDelta: -take, reason: d.reason });
          need -= take;
          sliceLeft -= take;
          if (sliceLeft === 0 && si < slices.length - 1) {
            si++;
            sliceLeft = slices[si]!.qty;
          }
        }
      }
      continue;
    }
    const available =
      first.scope === "variant"
        ? await scopedQty(db, orgId, branchId, first.productId, { kind: "variant", variantId: first.variantId! })
        : await currentQty(db, orgId, branchId, first.productId);
    if (available < g.total) {
      throw new ApiError(
        409,
        "INSUFFICIENT_STOCK",
        g.demands.some((d) => d.type === "consumption")
          ? `Ingrédient insuffisant « ${first.name} » : ${available} en stock, ${g.total} nécessaires.`
          : `Stock insuffisant : ${available} en stock, ${g.total} demandés.`,
      );
    }
    for (const d of g.demands) {
      movements.push({ productId: d.productId, variantId: d.variantId, batchId: null, type: d.type, qtyDelta: -d.qtyBase, reason: d.reason });
    }
  }
  return movements;
}

/**
 * Reverse EXACTLY the stock movements of a sale (same product, variant and
 * lot; recipe ingredients included) as new `return` rows — never an edit
 * (ADR-0004). Returns false when the sale has no recorded movements (legacy
 * fallback handled by the caller).
 */
export async function reverseSaleMovements(
  db: TenantDb,
  orgId: string,
  sale: { id: string; branchId: string },
  userId: string,
  reason: string,
  newId: () => string,
): Promise<boolean> {
  const { rows } = await db.execute(sql`
    select product_id::text as product_id, variant_id::text as variant_id, batch_id::text as batch_id,
           sum(qty_delta)::bigint as qty
    from stock_movements
    where org_id = ${orgId} and reference = ${sale.id} and branch_id = ${sale.branchId}
      and type in ('sale', 'consumption')
    group by product_id, variant_id, batch_id
  `);
  const list = rows as Array<{ product_id: string; variant_id: string | null; batch_id: string | null; qty: string | number }>;
  if (list.length === 0) return false;
  for (const pid of [...new Set(list.map((r) => r.product_id))].sort()) {
    await lockProduct(db, orgId, pid);
  }
  for (const r of list) {
    const qty = -Number(r.qty);
    if (qty <= 0) continue;
    await db.insert(stockMovements).values({
      id: newId(),
      orgId,
      branchId: sale.branchId,
      productId: r.product_id,
      variantId: r.variant_id,
      batchId: r.batch_id,
      type: "return",
      qtyDelta: qty,
      reference: sale.id,
      reason,
      createdById: userId,
    });
  }
  return true;
}
