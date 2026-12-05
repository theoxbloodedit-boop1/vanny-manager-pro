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
import { desc, eq, inArray, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb, type TenantDb } from "../db/tenant";
import { branches } from "../db/schema/org";
import { branchProductSettings, productBatches, productVariants, products, stockMovements } from "../db/schema/catalog";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { AuthorizationError, authorize, authorizeBranchScope } from "./rbac/authorize";
import { stockTransferItems, stockTransfers } from "../db/schema/branch-ops";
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
    // 0024 — a person sees the stock of the branches where they may see it.
    const scope = await authorizeBranchScope(db, { userId, permission: "inventory.view", branchId });
    const scopeSql = scope.branchIds
      ? sql`and m.branch_id in (${sql.join(scope.branchIds.map((id) => sql`${id}::uuid`), sql`, `)})`
      : sql``;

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
        ${scopeSql}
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
    const scope = await authorizeBranchScope(db, { userId, permission: "inventory.view", branchId });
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
      .where(scope.branchIds ? inArray(stockMovements.branchId, scope.branchIds) : undefined)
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

    const resolved = await prepareTransferItems(db, orgId, body);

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

/**
 * Shared by the immediate and the 2-step transfer: validates both branches,
 * resolves every item (unit, variant, lot), locks the products (sorted, no
 * deadlock) and checks the stock at the origin covers everything.
 */
type TransferLine = {
  productId: string;
  qty: number;
  scope: StockScope;
  variantId: string | null;
  batchId: string | null;
};

async function prepareTransferItems(
  db: TenantDb,
  orgId: string,
  body: { fromBranchId: string; toBranchId: string; items: z.infer<typeof transferItem>[] },
): Promise<TransferLine[]> {
  await assertBranch(db, body.fromBranchId);
  await assertBranch(db, body.toBranchId);
  const seen = new Set<string>();
  const resolved: TransferLine[] = [];
  for (const item of body.items) {
    const key = `${item.productId}:${item.variantId ?? ""}:${item.batchId ?? ""}`;
    if (seen.has(key)) {
      throw new ApiError(400, "DUPLICATE_ITEM", "Un produit apparaît deux fois dans le transfert.");
    }
    seen.add(key);
    const product = await assertIsGoods(db, item.productId, orgId);
    const r = await resolveScope(db, orgId, product, item);
    resolved.push({ productId: item.productId, qty: baseQty(item.qty, product.unitFactor, product.unit), ...r });
  }
  for (const pid of [...new Set(resolved.map((r) => r.productId))].sort()) {
    await lockProduct(db, orgId, pid);
  }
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
  return resolved;
}

// ---------------------------------------------------------------------------
// 0024 — Two-step transfer: SHIP (stock leaves the origin) → RECEIVE (stock
// enters the destination) or CANCEL (stock goes back to the origin).
// Every step writes append-only stock_movements rows with the transfer
// reference; the transfer row only tracks its status (who / when).
// ---------------------------------------------------------------------------

const shipBody = z
  .object({
    fromBranchId: z.string().uuid(),
    toBranchId: z.string().uuid(),
    items: z.array(transferItem).min(1).max(100),
    note: z.string().max(300).optional(),
    /** Client-generated key: a double tap / retry never ships twice. */
    idempotencyKey: z.string().min(8).max(80).optional(),
  })
  .strict()
  .refine((b) => b.fromBranchId !== b.toBranchId, {
    message: "Un transfert part et arrive en deux succursales distinctes.",
    path: ["toBranchId"],
  });

export async function shipTransfer(headers: Headers, raw: unknown) {
  const body = shipBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    // Shipping needs the right at the ORIGIN only: the destination receives.
    await authorize(db, { userId, permission: "inventory.transfer", branchId: body.fromBranchId });
    if (body.idempotencyKey) {
      const [dup] = await db
        .select({ id: stockTransfers.id, reference: stockTransfers.reference, status: stockTransfers.status })
        .from(stockTransfers)
        .where(eq(stockTransfers.idempotencyKey, body.idempotencyKey))
        .limit(1);
      if (dup) return { id: dup.id, reference: dup.reference, status: dup.status, replayed: true };
    }
    const [dest] = await db.select({ isActive: branches.isActive }).from(branches).where(eq(branches.id, body.toBranchId)).limit(1);
    if (dest && dest.isActive === false) {
      throw new ApiError(409, "BRANCH_INACTIVE", "La succursale de destination est désactivée.");
    }
    const lines = await prepareTransferItems(db, orgId, body);
    const id = uuidv7();
    const reference = `TRF-${id.slice(-8).toUpperCase()}`;
    await db.insert(stockTransfers).values({
      id,
      orgId,
      reference,
      fromBranchId: body.fromBranchId,
      toBranchId: body.toBranchId,
      status: "in_transit",
      note: body.note ?? null,
      idempotencyKey: body.idempotencyKey ?? null,
      shippedBy: userId,
    });
    for (const l of lines) {
      await db.insert(stockTransferItems).values({
        id: uuidv7(),
        orgId,
        transferId: id,
        productId: l.productId,
        variantId: l.variantId,
        batchId: l.batchId,
        qty: l.qty,
      });
      await db.insert(stockMovements).values({
        id: uuidv7(),
        orgId,
        branchId: body.fromBranchId,
        productId: l.productId,
        variantId: l.variantId,
        batchId: l.batchId,
        counterpartyBranchId: body.toBranchId,
        type: "transfer_out",
        qtyDelta: -l.qty,
        reference,
        reason: "Expédié — en route",
        createdById: userId,
      });
    }
    return { id, reference, status: "in_transit" as const, replayed: false };
  });
}

const transferActionBody = z.object({ id: z.string().uuid() }).strict();

/** Lock the transfer row and fail unless it is still in transit (no double receive / cancel). */
async function lockInTransit(db: TenantDb, id: string) {
  const { rows } = await db.execute(sql`
    select id::text as id, from_branch_id::text as from_branch_id, to_branch_id::text as to_branch_id,
           status, reference
    from stock_transfers where id = ${id}::uuid for update
  `);
  const t = (rows as Array<{ id: string; from_branch_id: string; to_branch_id: string; status: string; reference: string }>)[0];
  if (!t) throw new ApiError(404, "NOT_FOUND", "Transfert introuvable.");
  if (t.status !== "in_transit") {
    throw new ApiError(
      409,
      "TRANSFER_ALREADY_CLOSED",
      t.status === "received" ? "Ce transfert a déjà été reçu." : "Ce transfert a été annulé.",
    );
  }
  return t;
}

export async function receiveTransfer(headers: Headers, raw: unknown) {
  const body = transferActionBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const t = await lockInTransit(db, body.id);
    // Receiving = checking goods INTO your branch: the transfer right, or the
    // stock-adjust right of a branch manager, at the DESTINATION.
    try {
      await authorize(db, { userId, permission: "inventory.transfer", branchId: t.to_branch_id });
    } catch (e) {
      if (!(e instanceof AuthorizationError) || e.reason !== "FORBIDDEN") throw e;
      await authorize(db, { userId, permission: "inventory.adjust", branchId: t.to_branch_id });
    }
    const items = await db.select().from(stockTransferItems).where(eq(stockTransferItems.transferId, t.id));
    for (const it of items) {
      await db.insert(stockMovements).values({
        id: uuidv7(),
        orgId,
        branchId: t.to_branch_id,
        productId: it.productId,
        variantId: it.variantId,
        batchId: it.batchId,
        counterpartyBranchId: t.from_branch_id,
        type: "transfer_in",
        qtyDelta: it.qty,
        reference: t.reference,
        reason: "Reçu",
        createdById: userId,
      });
    }
    await db
      .update(stockTransfers)
      .set({ status: "received", receivedBy: userId, receivedAt: new Date() })
      .where(eq(stockTransfers.id, t.id));
    return { id: t.id, reference: t.reference, status: "received" as const };
  });
}

export async function cancelTransfer(headers: Headers, raw: unknown) {
  const body = transferActionBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const t = await lockInTransit(db, body.id);
    await authorize(db, { userId, permission: "inventory.transfer", branchId: t.from_branch_id });
    const items = await db.select().from(stockTransferItems).where(eq(stockTransferItems.transferId, t.id));
    for (const it of items) {
      // The goods come back to the origin: a compensating entry, never an edit.
      await db.insert(stockMovements).values({
        id: uuidv7(),
        orgId,
        branchId: t.from_branch_id,
        productId: it.productId,
        variantId: it.variantId,
        batchId: it.batchId,
        counterpartyBranchId: t.to_branch_id,
        type: "transfer_in",
        qtyDelta: it.qty,
        reference: t.reference,
        reason: "Transfert annulé — retour",
        createdById: userId,
      });
    }
    await db
      .update(stockTransfers)
      .set({ status: "cancelled", cancelledBy: userId, cancelledAt: new Date() })
      .where(eq(stockTransfers.id, t.id));
    return { id: t.id, reference: t.reference, status: "cancelled" as const };
  });
}

/** Transfers touching the branches the caller may see (newest first). */
export async function listTransfers(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const branchId = query.get("branchId") ?? undefined;
  return withTenantDb(orgId, async (db) => {
    const scope = await authorizeBranchScope(db, { userId, permission: "inventory.view", branchId });
    const where = scope.branchIds
      ? sql`(${inArray(stockTransfers.fromBranchId, scope.branchIds)} or ${inArray(stockTransfers.toBranchId, scope.branchIds)})`
      : undefined;
    const rows = await db.select().from(stockTransfers).where(where).orderBy(desc(stockTransfers.shippedAt)).limit(100);
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const items = await db
      .select({
        transferId: stockTransferItems.transferId,
        productId: stockTransferItems.productId,
        qty: stockTransferItems.qty,
        productName: sql<string>`${products.name}`,
        variantName: sql<string | null>`${productVariants.name}`,
      })
      .from(stockTransferItems)
      .leftJoin(products, eq(stockTransferItems.productId, products.id))
      .leftJoin(productVariants, eq(stockTransferItems.variantId, productVariants.id))
      .where(inArray(stockTransferItems.transferId, ids));
    const names = new Map((await db.select({ id: branches.id, name: branches.name }).from(branches)).map((b) => [b.id, b.name]));
    return rows.map((r) => ({
      id: r.id,
      reference: r.reference,
      status: r.status,
      fromBranchId: r.fromBranchId,
      fromBranchName: names.get(r.fromBranchId) ?? "—",
      toBranchId: r.toBranchId,
      toBranchName: names.get(r.toBranchId) ?? "—",
      note: r.note,
      shippedAt: r.shippedAt,
      receivedAt: r.receivedAt,
      cancelledAt: r.cancelledAt,
      items: items.filter((i) => i.transferId === r.id).map((i) => ({
        productId: i.productId,
        name: i.variantName ? `${i.productName} · ${i.variantName}` : i.productName,
        qty: i.qty,
      })),
    }));
  });
}

