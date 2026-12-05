/**
 * Phase 2 (ADR-0018) — INVENTORY: the append-only stock ledger and its
 * derived quantities.
 *
 * Invariants enforced here:
 *  - D1: this module NEVER updates or deletes a stock movement. Corrections
 *    are new `adjustment` rows (a DB trigger would reject a mutation anyway).
 *  - D3: a transfer is ONE transaction with TWO writes per item. Any failure
 *    (insufficient stock, FK, constraint) rolls back the whole transfer —
 *    both branches move together or neither does.
 *  - D4: a movement that would make a branch's stock negative is rejected
 *    with 409 INSUFFICIENT_STOCK; `kind = service` products never move stock
 *    (409 SERVICE_NO_STOCK).
 *
 * Concurrency (ADR-0018 §4): the stock check and the writes happen in the
 * same transaction; a transaction-level advisory lock per (org, product)
 * serializes concurrent transfers/adjustments of the same product so the
 * check-then-write cannot interleave.
 */
import { desc, eq, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb, type TenantDb } from "../db/tenant";
import { branches } from "../db/schema/org";
import { branchProductSettings, productBatches, productVariants, products, stockMovements } from "../db/schema/catalog";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";
import { milliToBase, toMilli } from "../lib/catalog-units";
import {
  assertBatchOf,
  assertPackagingOf,
  assertVariantOf,
  loadStockProduct,
  scopedQty,
  type StockProduct,
  type StockScope,
} from "./stock-scope";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** Quantity: integer (legacy) or up to 3 decimals for divisible units (0022). */
const qtySchema = z.union([
  z.number().positive().max(1_000_000),
  z.string().trim().min(1).max(20),
]);

/** Outgoing movement types that always need a reason (ADR-0004). */
const OUT_TYPES = ["loss", "breakage", "expiry"] as const;

export const movementBody = z
  .object({
    type: z.enum(["purchase", "adjustment", "loss", "breakage", "expiry"]),
    branchId: z.string().uuid(),
    productId: z.string().uuid(),
    /** Units moved (positive), in SALE units — or packagings when packagingId is set. */
    qty: qtySchema,
    /** For adjustment: which way the stock moves. */
    direction: z.enum(["in", "out"]).optional(),
    reference: z.string().min(1).max(120).optional(),
    reason: z.string().min(3).max(500).optional(),
    /** 0022 — variant scope (mandatory for `variant` items). */
    variantId: z.string().uuid().optional(),
    /** 0022 — lot scope (mandatory for `batch` items). */
    batchId: z.string().uuid().optional(),
    /** 0022 — quantity expressed in this packaging (1 casier = 20). */
    packagingId: z.string().uuid().optional(),
  })
  .refine((b) => b.type !== "adjustment" || b.reason !== undefined, {
    message: "Un motif est obligatoire pour un ajustement (ADR-0004).",
    path: ["reason"],
  })
  .refine((b) => !(OUT_TYPES as readonly string[]).includes(b.type) || b.reason !== undefined, {
    message: "Un motif est obligatoire pour une perte, une casse ou un retrait de lot périmé.",
    path: ["reason"],
  })
  .refine((b) => b.type !== "adjustment" || b.direction !== undefined, {
    message: "Une direction (in/out) est obligatoire pour un ajustement.",
    path: ["direction"],
  });

const transferItem = z
  .object({
    productId: z.string().uuid(),
    qty: qtySchema,
    variantId: z.string().uuid().optional(),
    batchId: z.string().uuid().optional(),
  })
  .strict();

export const transferBody = z
  .object({
    fromBranchId: z.string().uuid(),
    toBranchId: z.string().uuid(),
    items: z.array(transferItem).min(1).max(100),
    reference: z.string().min(1).max(120).optional(),
  })
  .strict()
  .refine((b) => b.fromBranchId !== b.toBranchId, {
    message: "Un transfert part et arrive en deux succursales distinctes.",
    path: ["toBranchId"],
  });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Current quantity of a product at a branch, recomputed from the ledger.
 * Same definition as the `branch_stock` view (ADR-0018 D2).
 *
 * RLS note: `stock_movements` rows are filtered by the tenant policy, so a
 * caller can never read another org's stock.
 */
export async function currentQty(
  db: TenantDb,
  orgId: string,
  branchId: string,
  productId: string,
): Promise<number> {
  // org_id filter is defense-in-depth on top of the tenant RLS scope.
  const { rows } = await db.execute(sql`
      select coalesce(sum(sm.qty_delta), 0)::bigint as qty
      from stock_movements sm
      where sm.org_id = ${orgId}
        and sm.branch_id = ${branchId}
        and sm.product_id = ${productId}
    `);
  return Number((rows[0] as { qty?: number } | undefined)?.qty ?? 0);
}

/**
 * Serialize check-then-write per (org, product) across concurrent
 * transactions. Held until COMMIT/ROLLBACK of the surrounding
 * `withTenantDb` transaction (ADR-0018 §4, risk 1).
 */
export async function lockProduct(db: TenantDb, orgId: string, productId: string): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtext('vanny-stock:' || ${orgId} || ':' || ${productId}))`,
  );
}

/** The branch must exist in this org (RLS makes it fail-closed). */
async function assertBranch(db: TenantDb, branchId: string): Promise<void> {
  const rows = await db
    .select({ id: branches.id })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  if (rows.length === 0) throw new ApiError(404, "NOT_FOUND", "Succursale introuvable.");
}

/**
 * A `kind = service` product never moves stock (ADR-0018 D4); a recipe item
 * (dish) has no own stock either — its ingredients do (0022).
 */
async function assertIsGoods(db: TenantDb, productId: string, orgId?: string): Promise<StockProduct> {
  const product = orgId
    ? await loadStockProduct(db, orgId, productId)
    : await (async () => {
        const [row] = await db.select({ orgId: products.orgId }).from(products).where(eq(products.id, productId)).limit(1);
        if (!row) throw new ApiError(404, "NOT_FOUND", "Produit introuvable.");
        return loadStockProduct(db, row.orgId, productId);
      })();
  if (product.kind === "service") {
    throw new ApiError(
      409,
      "SERVICE_NO_STOCK",
      "Les services ne touchent pas le stock — enregistrez la vente sans quantité.",
    );
  }
  if (product.itemType === "recipe") {
    throw new ApiError(
      409,
      "RECIPE_NO_STOCK",
      "Un plat n’a pas de stock propre : réceptionnez ses ingrédients.",
    );
  }
  return product;
}

/**
 * 0022 — resolve the stock scope of a movement from the item type:
 * `variant` items move per variant, `batch` items per lot, everything else
 * (and every legacy product) at product level — exactly as before.
 */
async function resolveScope(
  db: TenantDb,
  orgId: string,
  product: StockProduct,
  input: { variantId?: string | undefined; batchId?: string | undefined },
): Promise<{ scope: StockScope; variantId: string | null; batchId: string | null }> {
  if (input.variantId) await assertVariantOf(db, orgId, product.id, input.variantId);
  if (product.itemType === "variant") {
    if (!input.variantId) {
      throw new ApiError(400, "VARIANT_REQUIRED", `Choisissez la variante de « ${product.name} » (taille, couleur…).`);
    }
    return { scope: { kind: "variant", variantId: input.variantId }, variantId: input.variantId, batchId: null };
  }
  if (product.itemType === "batch") {
    if (!input.batchId) {
      throw new ApiError(
        400,
        "BATCH_REQUIRED",
        `Choisissez le lot de « ${product.name} » (un nouveau lot s’enregistre par une réception).`,
      );
    }
    await assertBatchOf(db, orgId, product.id, input.batchId);
    return { scope: { kind: "batch", batchId: input.batchId }, variantId: input.variantId ?? null, batchId: input.batchId };
  }
  if (input.batchId) await assertBatchOf(db, orgId, product.id, input.batchId);
  return { scope: { kind: "product" }, variantId: input.variantId ?? null, batchId: input.batchId ?? null };
}

/** Exact base-unit quantity (integer) from a typed quantity and a factor. */
function baseQty(input: number | string, factor: number, unitLabel: string): number {
  const milli = toMilli(input);
  const base = milli === null ? null : milliToBase(milli, factor);
  if (base === null) {
    throw new ApiError(
      400,
      "INVALID_QTY",
      `Quantité invalide pour l’unité « ${unitLabel} » (elle doit correspondre à un nombre entier d’unités de stock).`,
    );
  }
  return base;
}

async function qtyInScope(
  db: TenantDb,
  orgId: string,
  branchId: string,
  productId: string,
  scope: StockScope,
): Promise<number> {
  return scope.kind === "product"
    ? currentQty(db, orgId, branchId, productId)
    : scopedQty(db, orgId, branchId, productId, scope);
}

// ---------------------------------------------------------------------------
// Read: stock positions & movements
// ---------------------------------------------------------------------------

/**
 * Stock position per branch for every product that has moved, with the
 * low-stock flag (ADR-0018 D6: derived from `low_stock_threshold`, never
 * stored). Optional `?branchId=` filter.
 */
export async function listStock(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const branchId = query.get("branchId") ?? undefined;
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "inventory.view" });

    const branchRows = await db
      .select({ id: branches.id, name: branches.name })
      .from(branches);
    const branchName = new Map(branchRows.map((b) => [b.id, b.name]));

    // 0022: `variant` items are positioned per variant; every other item
    // (and every legacy product) per product — exactly as before.
    type Position = { branch_id: string; product_id: string; variant_id: string | null; qty: number | string };
    const { rows } = await db.execute(sql`
      select m.branch_id::text as branch_id,
             m.product_id::text as product_id,
             (case when p.item_type = 'variant' then m.variant_id end)::text as variant_id,
             sum(m.qty_delta)::bigint as qty
      from stock_movements m
      join products p on p.id = m.product_id
      where m.org_id = ${orgId}
        ${branchId ? sql`and m.branch_id = ${branchId}` : sql``}
      group by m.branch_id, m.product_id, (case when p.item_type = 'variant' then m.variant_id end)
    `);
    const pos = rows as Position[];

    const productIds = [...new Set(pos.map((p) => p.product_id))];
    const productRows =
      productIds.length > 0
        ? await db
            .select({
              id: products.id,
              name: products.name,
              sku: products.sku,
              unit: products.unit,
              baseUnit: products.baseUnit,
              unitFactor: products.unitFactor,
              itemType: products.itemType,
              activityId: products.activityId,
              threshold: products.lowStockThreshold,
            })
            .from(products)
            .where(
              sql`${products.id} in (${sql.join(
                productIds.map((id) => sql`${id}`),
                sql`, `,
              )})`,
            )
        : [];
    const byProduct = new Map(productRows.map((p) => [p.id, p]));
    const variantIds = [...new Set(pos.map((p) => p.variant_id).filter((v): v is string => Boolean(v)))];
    const variantRows =
      variantIds.length > 0
        ? await db
            .select({ id: productVariants.id, name: productVariants.name, threshold: productVariants.lowStockThreshold })
            .from(productVariants)
            .where(sql`${productVariants.id} in (${sql.join(variantIds.map((id) => sql`${id}`), sql`, `)})`)
        : [];
    const byVariant = new Map(variantRows.map((v) => [v.id, v]));
    const settingRows = productIds.length > 0
      ? await db
          .select({ branchId: branchProductSettings.branchId, productId: branchProductSettings.productId, threshold: branchProductSettings.lowStockThreshold })
          .from(branchProductSettings)
      : [];
    const branchThreshold = new Map(settingRows.map((r) => [`${r.branchId}:${r.productId}`, r.threshold]));
    // Lots with expired/blocked stock, per (branch, product) — pharmacy alert.
    const { rows: lotRows } = await db.execute(sql`
      select sm.branch_id::text as branch_id, sm.product_id::text as product_id,
             coalesce(sum(sm.qty_delta) filter (where b.blocked_at is not null or (b.expires_on is not null and b.expires_on < current_date)), 0)::bigint as unusable
      from stock_movements sm join product_batches b on b.id = sm.batch_id
      where sm.org_id = ${orgId}
      group by sm.branch_id, sm.product_id
    `);
    const unusableBy = new Map(
      (lotRows as Array<{ branch_id: string; product_id: string; unusable: string | number }>).map((r) => [
        `${r.branch_id}:${r.product_id}`,
        Number(r.unusable),
      ]),
    );

    return pos
      .map((p) => {
        const product = byProduct.get(p.product_id);
        if (!product) return null;
        const variant = p.variant_id ? byVariant.get(p.variant_id) : undefined;
        const qtyBase = Number(p.qty);
        const factor = product.unitFactor || 1;
        const qty = factor > 1 ? Math.round((qtyBase / factor) * 1000) / 1000 : qtyBase;
        const override = branchThreshold.get(`${p.branch_id}:${p.product_id}`);
        const threshold = override ?? variant?.threshold ?? product.threshold;
        const lowStock = threshold !== null && threshold !== undefined && qty < threshold;
        return {
          branchId: p.branch_id,
          branchName: branchName.get(p.branch_id) ?? "—",
          productId: p.product_id,
          productName: variant ? `${product.name} · ${variant.name}` : product.name,
          variantId: p.variant_id,
          variantName: variant?.name ?? null,
          sku: product.sku,
          unit: product.unit,
          baseUnit: product.baseUnit,
          unitFactor: factor,
          itemType: product.itemType,
          activityId: product.activityId,
          qty,
          qtyBase,
          unusableQtyBase: unusableBy.get(`${p.branch_id}:${p.product_id}`) ?? 0,
          lowStockThreshold: threshold ?? null,
          lowStock,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .sort((a, b) =>
        a.branchName === b.branchName
          ? a.productName.localeCompare(b.productName, "fr")
          : a.branchName.localeCompare(b.branchName, "fr"),
      );
  });
}

/** Recent ledger entries (newest first). Read-only by design — no edits. */
export async function listMovements(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const limit = Math.min(Number(query.get("limit") ?? 50) || 50, 200);
  const branchId = query.get("branchId") ?? undefined;
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "inventory.view" });
    const rows = await db
      .select({
        id: stockMovements.id,
        type: stockMovements.type,
        qtyDelta: stockMovements.qtyDelta,
        branchId: stockMovements.branchId,
        counterpartyBranchId: stockMovements.counterpartyBranchId,
        reference: stockMovements.reference,
        reason: stockMovements.reason,
        createdAt: stockMovements.createdAt,
        branchName: sql<string>`${branches.name}`,
        productName: sql<string>`${products.name}`,
        sku: sql<string | null>`${products.sku}`,
        // 0022 — variant / lot / unit context of each movement.
        variantName: sql<string | null>`${productVariants.name}`,
        lotNumber: sql<string | null>`${productBatches.lotNumber}`,
        unit: sql<string | null>`${products.unit}`,
        unitFactor: sql<number | null>`${products.unitFactor}`,
      })
      .from(stockMovements)
      .leftJoin(branches, eq(stockMovements.branchId, branches.id))
      .leftJoin(products, eq(stockMovements.productId, products.id))
      .leftJoin(productVariants, eq(stockMovements.variantId, productVariants.id))
      .leftJoin(productBatches, eq(stockMovements.batchId, productBatches.id))
      .where(branchId ? eq(stockMovements.branchId, branchId) : undefined)
      .orderBy(desc(stockMovements.createdAt))
      .limit(limit);
    return rows;
  });
}

// ---------------------------------------------------------------------------
// Write: purchases & adjustments (single-row documents)
// ---------------------------------------------------------------------------

export async function recordMovement(headers: Headers, raw: unknown) {
  const body = movementBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  const id = uuidv7();

  return withTenantDb(orgId, async (db) => {
    await authorize(db, {
      userId,
      permission: "inventory.adjust",
      branchId: body.branchId,
    });
    await assertBranch(db, body.branchId);
    const product = await assertIsGoods(db, body.productId, orgId);
    const { scope, variantId, batchId } = await resolveScope(db, orgId, product, body);
    const packaging = body.packagingId
      ? await assertPackagingOf(db, orgId, product.id, body.packagingId)
      : null;
    const qty = baseQty(body.qty, packaging?.factor ?? product.unitFactor, packaging?.label ?? product.unit);
    const isIn = body.type === "purchase" || (body.type === "adjustment" && body.direction === "in");
    const delta = isIn ? qty : -qty;
    await lockProduct(db, orgId, body.productId);

    const before = await qtyInScope(db, orgId, body.branchId, body.productId, scope);
    const after = before + delta;
    if (after < 0) {
      throw new ApiError(
        409,
        "INSUFFICIENT_STOCK",
        `Stock insuffisant : ${before} en stock, sortie de ${Math.abs(delta)} demandée.`,
      );
    }

    const [row] = await db
      .insert(stockMovements)
      .values({
        id,
        orgId,
        branchId: body.branchId,
        productId: body.productId,
        variantId,
        batchId,
        type: body.type,
        qtyDelta: delta,
        reference: body.reference ?? null,
        reason: body.reason ?? null,
        createdById: userId,
      })
      .returning({ id: stockMovements.id });
    if (!row) throw new ApiError(500, "INTERNAL", "Écriture du mouvement impossible.");
    return { id: row.id, qtyDelta: delta };
  });
}

// ---------------------------------------------------------------------------
// Write: atomic transfer (ADR-0018 D3)
// ---------------------------------------------------------------------------

/**
 * ONE transaction, TWO writes per item (`transfer_out` at the origin,
 * `transfer_in` at the destination, linked by the same reference). Any
 * failure anywhere rolls back the whole transfer — there is no intermediate
 * state between the two branches.
 */
export async function transferStock(headers: Headers, raw: unknown) {
  const body = transferBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  const transferRef = body.reference ?? `TRF-${uuidv7()}`;

  return withTenantDb(orgId, async (db) => {
    await authorize(db, {
      userId,
      permission: "inventory.transfer",
      branchId: body.fromBranchId,
    });
    await authorize(db, {
      userId,
      permission: "inventory.transfer",
      branchId: body.toBranchId,
    });

    // Validate branches and products up front (before taking any lock).
    await assertBranch(db, body.fromBranchId);
    await assertBranch(db, body.toBranchId);
    const seen = new Set<string>();
    const resolved: Array<{
      productId: string;
      qty: number;
      scope: StockScope;
      variantId: string | null;
      batchId: string | null;
    }> = [];
    for (const item of body.items) {
      const key = `${item.productId}:${item.variantId ?? ""}:${item.batchId ?? ""}`;
      if (seen.has(key)) {
        throw new ApiError(
          400,
          "DUPLICATE_ITEM",
          "Un produit apparaît deux fois dans le transfert.",
        );
      }
      seen.add(key);
      const product = await assertIsGoods(db, item.productId, orgId);
      const r = await resolveScope(db, orgId, product, item);
      resolved.push({
        productId: item.productId,
        qty: baseQty(item.qty, product.unitFactor, product.unit),
        ...r,
      });
    }

    // Lock each product before reading its stock (sorted: no lock-order deadlock).
    for (const pid of [...new Set(resolved.map((r) => r.productId))].sort()) {
      await lockProduct(db, orgId, pid);
    }

    // Stock at the origin must cover every item (in its scope).
    for (const item of resolved) {
      const avail = await qtyInScope(db, orgId, body.fromBranchId, item.productId, item.scope);
      if (avail < item.qty) {
        throw new ApiError(
          409,
          "INSUFFICIENT_STOCK",
          `Stock insuffisant à la succursale d'origine : ${avail} disponibles, ${item.qty} demandés.`,
        );
      }
    }

    // Both branches move together: one pair of rows per item.
    const written: string[] = [];
    for (const item of resolved) {
      const outId = uuidv7();
      const inId = uuidv7();
      await db.insert(stockMovements).values({
        id: outId,
        orgId,
        branchId: body.fromBranchId,
        productId: item.productId,
        variantId: item.variantId,
        batchId: item.batchId,
        counterpartyBranchId: body.toBranchId,
        type: "transfer_out",
        qtyDelta: -item.qty,
        reference: transferRef,
        reason: null,
        createdById: userId,
      });
      await db.insert(stockMovements).values({
        id: inId,
        orgId,
        branchId: body.toBranchId,
        productId: item.productId,
        variantId: item.variantId,
        batchId: item.batchId,
        counterpartyBranchId: body.fromBranchId,
        type: "transfer_in",
        qtyDelta: item.qty,
        reference: transferRef,
        reason: null,
        createdById: userId,
      });
      written.push(outId, inId);
    }
    return { reference: transferRef, movements: written };
  });
}
