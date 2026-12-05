/**
 * 0022 — Scoped stock helpers for the multi-activity catalogue.
 *
 * The ledger (`stock_movements`) stays the ONLY source of truth (ADR-0018 D2).
 * This module derives quantities at three scopes:
 *   - product   : Σ qty_delta (branch, product)               — legacy & `simple`
 *   - variant   : Σ qty_delta (branch, product, variant)      — `variant` items
 *   - batch     : Σ qty_delta (branch, batch)                 — `batch` items
 * and allocates outgoing quantities FEFO (first-expired, first-out) across the
 * VALID lots of a branch: not blocked and not past their expiry date. Expired
 * or blocked lots are never allocated to a sale (pharmacy rule).
 *
 * No function here writes the ledger; callers insert the movements inside
 * their own transaction, after `lockProduct()`.
 */
import { and, eq, sql } from "drizzle-orm";
import type { TenantDb } from "../db/tenant";
import {
  productBatches,
  productPackagings,
  productVariants,
  products,
} from "../db/schema/catalog";
import { ApiError } from "./errors";

export type StockScope =
  | { kind: "product" }
  | { kind: "variant"; variantId: string }
  | { kind: "batch"; batchId: string };

export async function scopedQty(
  db: TenantDb,
  orgId: string,
  branchId: string,
  productId: string,
  scope: StockScope,
): Promise<number> {
  const filter =
    scope.kind === "variant"
      ? sql`and sm.variant_id = ${scope.variantId}`
      : scope.kind === "batch"
        ? sql`and sm.batch_id = ${scope.batchId}`
        : sql``;
  const { rows } = await db.execute(sql`
    select coalesce(sum(sm.qty_delta), 0)::bigint as qty
    from stock_movements sm
    where sm.org_id = ${orgId}
      and sm.branch_id = ${branchId}
      and sm.product_id = ${productId}
      ${filter}
  `);
  return Number((rows[0] as { qty?: number | string } | undefined)?.qty ?? 0);
}

export interface BatchPosition {
  batchId: string;
  lotNumber: string;
  expiresOn: string | null;
  blocked: boolean;
  expired: boolean;
  qty: number;
}

/** Positive lot positions of a product at a branch, FEFO order. */
export async function batchPositions(
  db: TenantDb,
  orgId: string,
  branchId: string,
  productId: string,
  variantId?: string | null,
): Promise<BatchPosition[]> {
  const { rows } = await db.execute(sql`
    select b.id::text as batch_id, b.lot_number, b.expires_on::text as expires_on,
           (b.blocked_at is not null) as blocked,
           (b.expires_on is not null and b.expires_on < current_date) as expired,
           coalesce(sum(sm.qty_delta), 0)::bigint as qty
    from product_batches b
    join stock_movements sm
      on sm.batch_id = b.id and sm.org_id = b.org_id and sm.branch_id = ${branchId}
    where b.org_id = ${orgId}
      and b.product_id = ${productId}
      ${variantId ? sql`and b.variant_id = ${variantId}` : sql``}
    group by b.id, b.lot_number, b.expires_on, b.blocked_at
    having coalesce(sum(sm.qty_delta), 0) > 0
    order by b.expires_on asc nulls last, b.created_at asc
  `);
  return (rows as Array<{
    batch_id: string;
    lot_number: string;
    expires_on: string | null;
    blocked: boolean;
    expired: boolean;
    qty: number | string;
  }>).map((r) => ({
    batchId: r.batch_id,
    lotNumber: r.lot_number,
    expiresOn: r.expires_on,
    blocked: Boolean(r.blocked),
    expired: Boolean(r.expired),
    qty: Number(r.qty),
  }));
}

/**
 * FEFO allocation of `qtyBase` across VALID lots. Throws 409
 * INSUFFICIENT_STOCK (explaining the blocked/expired part) when the valid
 * stock is short. Returns one slice per lot used.
 */
export async function allocateFefo(
  db: TenantDb,
  orgId: string,
  branchId: string,
  productId: string,
  qtyBase: number,
  label: string,
  variantId?: string | null,
): Promise<Array<{ batchId: string; qty: number }>> {
  const positions = await batchPositions(db, orgId, branchId, productId, variantId);
  const valid = positions.filter((p) => !p.blocked && !p.expired);
  const validTotal = valid.reduce((a, p) => a + p.qty, 0);
  if (validTotal < qtyBase) {
    const unusable = positions.filter((p) => p.blocked || p.expired).reduce((a, p) => a + p.qty, 0);
    throw new ApiError(
      409,
      "INSUFFICIENT_STOCK",
      unusable > 0
        ? `Stock vendable insuffisant pour « ${label} » : ${validTotal} disponible(s) ; ${unusable} unité(s) sont dans des lots périmés ou bloqués (invendables).`
        : `Stock insuffisant pour « ${label} » : ${validTotal} en stock, ${qtyBase} demandé(s).`,
    );
  }
  const out: Array<{ batchId: string; qty: number }> = [];
  let rest = qtyBase;
  for (const p of valid) {
    if (rest <= 0) break;
    const take = Math.min(rest, p.qty);
    out.push({ batchId: p.batchId, qty: take });
    rest -= take;
  }
  return out;
}

/** Minimal product row needed by the stock-aware paths. */
export interface StockProduct {
  id: string;
  name: string;
  kind: "product" | "service";
  itemType: string;
  unit: string;
  baseUnit: string | null;
  unitFactor: number;
  consumeRecipe: boolean;
  costUsdMinor: number | null;
  costCdfMinor: number | null;
}

export async function loadStockProduct(db: TenantDb, orgId: string, productId: string): Promise<StockProduct> {
  const [p] = await db
    .select({
      id: products.id,
      name: products.name,
      kind: products.kind,
      itemType: products.itemType,
      unit: products.unit,
      baseUnit: products.baseUnit,
      unitFactor: products.unitFactor,
      consumeRecipe: products.consumeRecipe,
      costUsdMinor: products.costUsdMinor,
      costCdfMinor: products.costCdfMinor,
    })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.orgId, orgId)))
    .limit(1);
  if (!p) throw new ApiError(404, "NOT_FOUND", "Produit introuvable.");
  return p as StockProduct;
}

/** The variant must belong to the product, in this org, and be active. */
export async function assertVariantOf(
  db: TenantDb,
  orgId: string,
  productId: string,
  variantId: string,
) {
  const [v] = await db
    .select({
      id: productVariants.id,
      name: productVariants.name,
      priceUsdMinor: productVariants.priceUsdMinor,
      priceCdfMinor: productVariants.priceCdfMinor,
      costUsdMinor: productVariants.costUsdMinor,
      costCdfMinor: productVariants.costCdfMinor,
    })
    .from(productVariants)
    .where(
      and(
        eq(productVariants.id, variantId),
        eq(productVariants.productId, productId),
        eq(productVariants.orgId, orgId),
        eq(productVariants.isActive, true),
      ),
    )
    .limit(1);
  if (!v) throw new ApiError(400, "INVALID_VARIANT", "Cette variante n’appartient pas au produit sélectionné.");
  return v;
}

export async function assertPackagingOf(
  db: TenantDb,
  orgId: string,
  productId: string,
  packagingId: string,
) {
  const [pk] = await db
    .select()
    .from(productPackagings)
    .where(
      and(
        eq(productPackagings.id, packagingId),
        eq(productPackagings.productId, productId),
        eq(productPackagings.orgId, orgId),
        eq(productPackagings.isActive, true),
      ),
    )
    .limit(1);
  if (!pk) throw new ApiError(400, "INVALID_PACKAGING", "Ce conditionnement n’appartient pas à l’article.");
  return pk;
}

export async function assertBatchOf(db: TenantDb, orgId: string, productId: string, batchId: string) {
  const [b] = await db
    .select()
    .from(productBatches)
    .where(and(eq(productBatches.id, batchId), eq(productBatches.productId, productId), eq(productBatches.orgId, orgId)))
    .limit(1);
  if (!b) throw new ApiError(400, "INVALID_BATCH", "Ce lot n’appartient pas à l’article.");
  return b;
}

/**
 * Barcode uniqueness across products, variants and packagings of the org
 * (active rows). Serialized per (org, code) with a transaction advisory lock
 * so two concurrent creations cannot both pass the check.
 */
export async function assertBarcodeFree(
  db: TenantDb,
  orgId: string,
  code: string | null | undefined,
  exclude?: { productId?: string; variantId?: string; packagingId?: string },
): Promise<void> {
  const c = code?.trim();
  if (!c) return;
  await db.execute(sql`select pg_advisory_xact_lock(hashtext('vanny-barcode:' || ${orgId} || ':' || ${c}))`);
  const { rows } = await db.execute(sql`
    select 'product' as kind, p.id::text as id, p.name as name from products p
      where p.org_id = ${orgId} and p.barcode = ${c}
        ${exclude?.productId ? sql`and p.id <> ${exclude.productId}` : sql``}
    union all
    select 'variant', v.id::text, p.name || ' · ' || v.name from product_variants v join products p on p.id = v.product_id
      where v.org_id = ${orgId} and v.is_active and v.barcode = ${c}
        ${exclude?.variantId ? sql`and v.id <> ${exclude.variantId}` : sql``}
    union all
    select 'packaging', k.id::text, p.name || ' · ' || k.label from product_packagings k join products p on p.id = k.product_id
      where k.org_id = ${orgId} and k.is_active and k.barcode = ${c}
        ${exclude?.packagingId ? sql`and k.id <> ${exclude.packagingId}` : sql``}
    limit 1
  `);
  const hit = rows[0] as { name?: string } | undefined;
  if (hit) {
    throw new ApiError(409, "BARCODE_EXISTS", `Ce code-barres est déjà utilisé par « ${hit.name} ».`);
  }
}
