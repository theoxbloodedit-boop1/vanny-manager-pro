/**
 * Phase 2 (ADR-0018) — CATALOG: categories + products with independent
 * USD/CDF prices (ADR-0005), low-stock thresholds, and unaccent search.
 *
 * Every function: validate input → resolve the caller's active org →
 * `authorize()` (business permission, RLS-scoped) → operate inside
 * `withTenantDb` (RLS-enforced, single transaction).
 *
 * Pricing rules (ADR-0018 D5):
 *   - create: at least ONE price (USD or CDF); both allowed, independent.
 *   - update: a price may be changed; the product may never end up with
 *     ZERO prices (deactivate it instead — D8).
 *   - no currency ever derived from the other (ADR-0005).
 */
import { and, eq, ilike, or, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import {
  categories,
  products,
  productPrices,
  stockMovements,
  productVariants,
  activities,
} from "../db/schema/catalog";
import { assertBarcodeFree } from "./stock-scope";
import { packagingsFor, recordPriceHistory, variantStockMap } from "./catalog-engine";
import { validateAttributes, type CatalogItemType, type Sector } from "../lib/catalog-templates";
import { uuidv7 } from "../lib/uuid";
import { computeMargin } from "../lib/money";
import { ApiError, isUniqueViolation } from "./errors";
import { decodeStoredImage, validateImageDataUrl, type StoredImage } from "./images";
import { activityLog } from "../db/schema/sections";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const priceAmount = z
  .number()
  .int()
  .min(1)
  .max(999_999_999_99) // minor units, sanity cap
;

const priceMap = z
  .object({
    USD: priceAmount.optional(),
    CDF: priceAmount.optional(),
  })
  .refine((p) => p.USD !== undefined || p.CDF !== undefined, {
    message: "Au moins un prix est requis (USD ou CDF).",
  });

const categoryBody = z.object({
  name: z.string().min(1).max(80),
  /** 0022 — owning activity (omitted/null = shared by every activity). */
  activityId: z.string().uuid().nullable().optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  icon: z.string().min(1).max(40).nullable().optional(),
  color: z
    .string()
    .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Couleur invalide (#RGB/#RRGGBB)")
    .nullable()
    .optional(),
});

const categoryUpdateBody = z
  .object({
    name: z.string().min(1).max(80).optional(),
    activityId: z.string().uuid().nullable().optional(),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
    icon: z.string().min(1).max(40).nullable().optional(),
    color: z
      .string()
      .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Couleur invalide (#RGB/#RRGGBB)")
      .nullable()
      .optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: "Rien à mettre à jour." });

// Category delete takes the id from the URL path (see /api/categories/[id]).

const productBody = z.object({
  name: z.string().min(1).max(120),
  categoryId: z.string().uuid().nullable().optional(),
  kind: z.enum(["product", "service"]).optional(),
  unit: z.string().min(1).max(20).optional(),
  sku: z.string().min(1).max(64).nullable().optional(),
  barcode: z.string().min(1).max(64).nullable().optional(),
  costUsdMinor: priceAmount.nullable().optional(),
  costCdfMinor: priceAmount.nullable().optional(),
  lowStockThreshold: z.number().int().min(0).max(1_000_000).nullable().optional(),
  /** ADR-0020: tax-exempt product (pharmacy/agro). */
  taxFree: z.boolean().optional(),
  /** ADR-0022: product photo (data-URL or asset URL). */
  imageUrl: z.string().min(1).max(2_000_000).nullable().optional(),
  prices: priceMap,
});

const productUpdateBody = z
  .object({
    name: z.string().min(1).max(120).optional(),
    categoryId: z.string().uuid().nullable().optional(),
    unit: z.string().min(1).max(20).optional(),
    sku: z.string().min(1).max(64).nullable().optional(),
    barcode: z.string().min(1).max(64).nullable().optional(),
    costUsdMinor: priceAmount.nullable().optional(),
    costCdfMinor: priceAmount.nullable().optional(),
    lowStockThreshold: z.number().int().min(0).max(1_000_000).nullable().optional(),
    isActive: z.boolean().optional(),
    /** ADR-0020: tax-exempt product (pharmacy/agro). */
    taxFree: z.boolean().optional(),
    /** ADR-0022: product photo (data-URL or asset URL). */
    imageUrl: z.string().min(1).max(2_000_000).nullable().optional(),
    /** 0022 — trade attributes, validated against the activity's template. */
    attributes: z.record(z.string(), z.unknown()).optional(),
    /** 0022 — move a product into an activity (or out of it with null). */
    activityId: z.string().uuid().nullable().optional(),
    /** 0022 — recipe items: consume ingredients when sold. */
    consumeRecipe: z.boolean().optional(),
    /**
     * ADR-0018 D5: `number` = set that currency's price, `null` = remove it,
     * omitted = unchanged. The product may never end up with zero prices —
     * the service rejects it (deactivate the product instead).
     */
    prices: z
      .object({
        USD: priceAmount.nullable().optional(),
        CDF: priceAmount.nullable().optional(),
      })
      .optional(),
  })
  .refine((b) => Object.keys(b).length > 0, {
    message: "Rien à mettre à jour.",
  });

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

export async function listCategories(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.view" });
    return db
      .select()
      .from(categories)
      .orderBy(categories.sortOrder, categories.name);
  });
}

export async function createCategory(headers: Headers, raw: unknown) {
  const body = categoryBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  const id = uuidv7();
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "categories.manage" });
    if (body.activityId) {
      const act = await db.select({ id: activities.id }).from(activities).where(eq(activities.id, body.activityId)).limit(1);
      if (act.length === 0) throw new ApiError(400, "INVALID_ACTIVITY", "Activité inconnue.");
    }
    try {
      await db.insert(categories).values({
        id,
        orgId,
        activityId: body.activityId ?? null,
        name: body.name,
        sortOrder: body.sortOrder ?? 0,
        icon: body.icon ?? null,
        color: body.color ?? null,
      });
    } catch (e) {
      if (isCategoryNameConflict(e)) {
        throw new ApiError(409, "CATEGORY_EXISTS", "Cette catégorie existe déjà.");
      }
      throw e;
    }
    return { id, name: body.name };
  });
}

/**
 * Unique-name violation on categories. drizzle 0.45 wraps the pg error
 * (DrizzleQueryError), so the constraint name lives in `e.cause`.
 */
function isCategoryNameConflict(e: unknown): boolean {
  return isUniqueViolation(e, "categories_org_name_uq") || isUniqueViolation(e, "categories_org_activity_name_uq");
}

/** Update a category (name, order, icon, color). Categories.manage only. */
export async function updateCategory(headers: Headers, categoryId: string, raw: unknown) {
  const body = categoryUpdateBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "categories.manage" });
    const existing = await db
      .select({ id: categories.id })
      .from(categories)
      .where(eq(categories.id, categoryId))
      .limit(1);
    if (existing.length === 0) {
      throw new ApiError(404, "NOT_FOUND", "Catégorie introuvable.");
    }
    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.sortOrder !== undefined) patch.sortOrder = body.sortOrder;
    if (body.icon !== undefined) patch.icon = body.icon;
    if (body.color !== undefined) patch.color = body.color;
    if (body.activityId !== undefined) {
      if (body.activityId) {
        const act = await db.select({ id: activities.id }).from(activities).where(eq(activities.id, body.activityId)).limit(1);
        if (act.length === 0) throw new ApiError(400, "INVALID_ACTIVITY", "Activité inconnue.");
      }
      patch.activityId = body.activityId;
    }
    try {
      await db.update(categories).set(patch).where(eq(categories.id, categoryId));
    } catch (e) {
      if (isCategoryNameConflict(e)) {
        throw new ApiError(409, "CATEGORY_EXISTS", "Cette catégorie existe déjà.");
      }
      throw e;
    }
    return { ok: true };
  });
}

/**
 * Delete a category. Products in it are kept but their category is cleared
 * (categoryId → null) — a product is never destroyed by a category cleanup.
 * Categories.manage only.
 */
export async function deleteCategory(headers: Headers, categoryId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "categories.manage" });
    const existing = await db
      .select({ id: categories.id })
      .from(categories)
      .where(eq(categories.id, categoryId))
      .limit(1);
    if (existing.length === 0) {
      throw new ApiError(404, "NOT_FOUND", "Catégorie introuvable.");
    }
    // Clear the category reference on products (FK is ON DELETE no action,
    // but we set it to null rather than cascade-destroy anything).
    await db
      .update(products)
      .set({ categoryId: null })
      .where(eq(products.categoryId, categoryId));
    await db.delete(categories).where(eq(categories.id, categoryId));
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

/**
 * List active products of the org, with category name, both prices, total
 * stock (derived) and a low-stock flag. `q` = unaccent/case-insensitive
 * search on name, sku and barcode (ADR-0018 D7).
 */
export async function listProducts(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const q = (query.get("q") ?? "").trim();
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.view" });

    // Total stock per product (derived from the append-only ledger), in BASE
    // units — optionally for one branch (?branchId=, used by the POS).
    const branchFilter = query.get("branchId");
    const stockBranch = branchFilter && /^[0-9a-f-]{36}$/i.test(branchFilter) ? branchFilter : null;
    const stockRows = await db
      .select({
        productId: stockMovements.productId,
        qty: sql<number>`coalesce(sum(${stockMovements.qtyDelta}), 0)`,
      })
      .from(stockMovements)
      .where(stockBranch ? eq(stockMovements.branchId, stockBranch) : undefined)
      .groupBy(stockMovements.productId);
    const stockByProduct = new Map(stockRows.map((r) => [r.productId, Number(r.qty)]));
    // 0022 — stock locked in expired/blocked lots (never sellable).
    const { rows: unusableRows } = await db.execute(sql`
      select sm.product_id::text as product_id, coalesce(sum(sm.qty_delta), 0)::bigint as qty
      from stock_movements sm join product_batches b on b.id = sm.batch_id
      where sm.org_id = ${orgId}
        and (b.blocked_at is not null or (b.expires_on is not null and b.expires_on < current_date))
        ${stockBranch ? sql`and sm.branch_id = ${stockBranch}` : sql``}
      group by sm.product_id
    `);
    const unusableByProduct = new Map(
      (unusableRows as Array<{ product_id: string; qty: string | number }>).map((r) => [r.product_id, Number(r.qty)]),
    );
    const variantStock = await variantStockMap(db, orgId, stockBranch);
    const activityFilter = query.get("activityId");

    const filters = [
      query.get("includeInactive") !== "1" ? eq(products.isActive, true) : undefined,
      activityFilter === "none"
        ? sql`${products.activityId} is null`
        : activityFilter && /^[0-9a-f-]{36}$/i.test(activityFilter)
          ? eq(products.activityId, activityFilter)
          : undefined,
    ];
    if (q) {
      const pattern = `%${q}%`;
      filters.push(
        or(
          ilike(sql`unaccent(${products.name})`, sql`unaccent(${pattern})`),
          ilike(products.sku, pattern),
          ilike(products.barcode, pattern),
          sql`exists (select 1 from product_variants pv where pv.product_id = ${products.id} and pv.org_id = ${orgId} and pv.is_active = true and (pv.sku ilike ${pattern} or pv.barcode ilike ${pattern}))`,
          sql`exists (select 1 from product_packagings pk where pk.product_id = ${products.id} and pk.org_id = ${orgId} and pk.is_active = true and pk.barcode ilike ${pattern})`,
        )!,
      );
    }

    const productRows = await db
      .select({
        id: products.id,
        name: products.name,
        sku: products.sku,
        barcode: products.barcode,
        kind: products.kind,
        unit: products.unit,
        isActive: products.isActive,
        lowStockThreshold: products.lowStockThreshold,
        taxFree: products.taxFree,
        // CRM: the cost basis (prix d'achat) ships with the list so the UI
        // can derive profit/margin — margin is NEVER stored, always derived
        // (see computeMargin). Internal, not customer-facing.
        costUsdMinor: products.costUsdMinor,
        costCdfMinor: products.costCdfMinor,
        // ADR: do NOT ship the full base64 image in the list response — a
        // single 1 MB photo would bloat the whole payload and fail at the edge
        // (this was the root cause of the "Sac Hermes" invisible-catalogue
        // bug). The list only carries a lightweight hasImage flag; the image
        // itself is served by /api/products/[id]/image.
        hasImage: sql<boolean>`${products.imageUrl} is not null`,
        categoryId: products.categoryId,
        categoryName: sql<string>`${categories.name}`,
        // 0022 — multi-activity catalogue.
        activityId: products.activityId,
        itemType: products.itemType,
        baseUnit: products.baseUnit,
        unitFactor: products.unitFactor,
        attributes: products.attributes,
        consumeRecipe: products.consumeRecipe,
        requiresPrescription: products.requiresPrescription,
      })
      .from(products)
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .where(and(...filters))
      .orderBy(products.name)
      .limit(500);

    const priceRows = await db
      .select({
        productId: productPrices.productId,
        currency: productPrices.currency,
        amount: productPrices.amountMinor,
      })
      .from(productPrices);
    const priceBy = new Map<string, { USD?: number; CDF?: number }>();
    for (const p of priceRows) {
      const key = p.productId;
      const entry = priceBy.get(key) ?? {};
      entry[p.currency] = p.amount;
      priceBy.set(key, entry);
    }

    const variantRows = await db
      .select()
      .from(productVariants)
      .where(eq(productVariants.isActive, true));
    const variantsByProduct = new Map<string, typeof variantRows>();
    for (const variant of variantRows) {
      const rows = variantsByProduct.get(variant.productId) ?? [];
      rows.push(variant);
      variantsByProduct.set(variant.productId, rows);
    }

    const packagingsByProduct = await packagingsFor(db, productRows.map((p) => p.id));

    return productRows.map((p) => {
      const prices = priceBy.get(p.id) ?? {};
      const factor = p.unitFactor || 1;
      const toSale = (base: number) => (factor > 1 ? Math.round((base / factor) * 1000) / 1000 : base);
      const stockedItem = p.kind === "product" && p.itemType !== "recipe";
      const totalStockBase = stockedItem ? (stockByProduct.get(p.id) ?? 0) : null;
      const totalStock = totalStockBase === null ? null : toSale(totalStockBase);
      const lowStock =
        stockedItem &&
        p.lowStockThreshold !== null &&
        (totalStock ?? 0) < p.lowStockThreshold;
      return {
        ...p,
        priceUsdMinor: prices.USD ?? null,
        priceCdfMinor: prices.CDF ?? null,
        costUsdMinor: p.costUsdMinor ?? null,
        costCdfMinor: p.costCdfMinor ?? null,
        // CRM — derived margin/profit per currency (never stored).
        marginUsdMinor: computeMargin(p.costUsdMinor ?? null, prices.USD ?? null).profitMinor,
        marginCdfMinor: computeMargin(p.costCdfMinor ?? null, prices.CDF ?? null).profitMinor,
        marginPctUsd: computeMargin(p.costUsdMinor ?? null, prices.USD ?? null).marginPct,
        marginPctCdf: computeMargin(p.costCdfMinor ?? null, prices.CDF ?? null).marginPct,
        totalStock,
        totalStockBase,
        unusableStock: toSale(unusableByProduct.get(p.id) ?? 0),
        lowStock,
        variants: (variantsByProduct.get(p.id) ?? []).map((v) => ({
          id: v.id, name: v.name, sku: v.sku, barcode: v.barcode,
          attributes: v.attributes,
          priceUsdMinor: v.priceUsdMinor ?? prices.USD ?? null,
          priceCdfMinor: v.priceCdfMinor ?? prices.CDF ?? null,
          // Own stock only for `variant` items (legacy variants share the product stock).
          stock: p.itemType === "variant" ? toSale(variantStock.get(v.id) ?? 0) : null,
        })),
        packagings: (packagingsByProduct.get(p.id) ?? []).map((k) => ({
          id: k.id, label: k.label, factor: k.factor, barcode: k.barcode, canSell: k.canSell,
          priceUsdMinor: k.priceUsdMinor, priceCdfMinor: k.priceCdfMinor,
        })),
      };
    });
  });
}

/**
 * Serve a single product's image as raw bytes.
 *
 * The list endpoint only returns a `hasImage` flag (see listProducts) so the
 * catalogue payload stays small. The full image is fetched on demand here,
 * decoded from its stored data-URL, and returned with the correct MIME type.
 * Authorization is the same as reading a product (`products.view`).
 */
export async function getProductImage(
  headers: Headers,
  productId: string,
): Promise<StoredImage> {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.view" });
    const rows = await db
      .select({ imageUrl: products.imageUrl })
      .from(products)
      .where(eq(products.id, productId))
      .limit(1);
    const imageUrl = rows[0]?.imageUrl;
    if (!imageUrl) {
      throw new ApiError(404, "NOT_FOUND", "Ce produit n’a pas de photo.");
    }
    // Audit F2: the served Content-Type comes from the BYTES, never from the
    // label stored in the data URL. Unrecognisable content is not echoed back.
    const image = decodeStoredImage(imageUrl);
    if (!image) {
      throw new ApiError(400, "INVALID_IMAGE", "Image mal formatée.");
    }
    return image;
  });
}

export async function createProduct(headers: Headers, raw: unknown) {
  const body = productBody.parse(raw);
  // ADR-0022: validate the product photo (fail-closed) before the write.
  const imageUrl = validateImageDataUrl(body.imageUrl);
  const { userId, orgId } = await requireActiveOrg(headers);
  const id = uuidv7();
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.create" });

    if (body.categoryId) {
      const cat = await db
        .select({ id: categories.id })
        .from(categories)
        .where(eq(categories.id, body.categoryId))
        .limit(1);
      if (cat.length === 0) {
        throw new ApiError(400, "INVALID_CATEGORY", "Catégorie inconnue.");
      }
    }

    // 0022 — barcodes are unique across products, variants and packagings.
    await assertBarcodeFree(db, orgId, body.barcode);
    try {
      await db.insert(products).values({
        id,
        orgId,
        name: body.name,
        categoryId: body.categoryId ?? null,
        kind: body.kind ?? "product",
        itemType: body.kind === "service" ? "service" : "simple",
        unit: body.unit ?? "piece",
        sku: body.sku ?? null,
        barcode: body.barcode ?? null,
        costUsdMinor: body.costUsdMinor ?? null,
        costCdfMinor: body.costCdfMinor ?? null,
        lowStockThreshold: body.lowStockThreshold ?? null,
        taxFree: body.taxFree ?? false,
        imageUrl,
      });
    } catch (e) {
      if (String(e).includes("products_org_sku_uq")) {
        throw new ApiError(409, "SKU_EXISTS", "Cette référence SKU existe déjà.");
      }
      throw e;
    }

    // Prices: at least one (validated by zod), both independent (ADR-0005).
    await db.insert(productPrices).values([
      ...(body.prices.USD !== undefined
        ? [{ productId: id, orgId, currency: "USD" as const, amountMinor: body.prices.USD, updatedBy: userId }]
        : []),
      ...(body.prices.CDF !== undefined
        ? [{ productId: id, orgId, currency: "CDF" as const, amountMinor: body.prices.CDF, updatedBy: userId }]
        : []),
    ]);
    await recordPriceHistory(db, orgId, userId, [
      ...(body.prices.USD !== undefined ? [{ productId: id, field: "price" as const, currency: "USD" as const, amountMinor: body.prices.USD }] : []),
      ...(body.prices.CDF !== undefined ? [{ productId: id, field: "price" as const, currency: "CDF" as const, amountMinor: body.prices.CDF }] : []),
      ...(body.costUsdMinor != null ? [{ productId: id, field: "cost" as const, currency: "USD" as const, amountMinor: body.costUsdMinor }] : []),
      ...(body.costCdfMinor != null ? [{ productId: id, field: "cost" as const, currency: "CDF" as const, amountMinor: body.costCdfMinor }] : []),
    ]);
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Produit créé", detail: { productId: id, name: body.name } });
    return { id };
  });
}

export async function updateProduct(
  headers: Headers,
  productId: string,
  raw: unknown,
) {
  const body = productUpdateBody.parse(raw);
  // ADR-0022: validate the product photo (fail-closed) before the write.
  const imageUrl = validateImageDataUrl(body.imageUrl);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.update" });

    const existing = await db
      .select({
        id: products.id,
        barcode: products.barcode,
        activityId: products.activityId,
        itemType: products.itemType,
        costUsdMinor: products.costUsdMinor,
        costCdfMinor: products.costCdfMinor,
      })
      .from(products)
      .where(eq(products.id, productId))
      .limit(1);
    if (existing.length === 0) {
      throw new ApiError(404, "NOT_FOUND", "Produit introuvable.");
    }
    const current = existing[0]!;

    // 0022 — barcode uniqueness (only when it changes), activity & attributes.
    if (body.barcode !== undefined && body.barcode !== current.barcode) {
      await assertBarcodeFree(db, orgId, body.barcode, { productId });
    }
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    const targetActivityId = body.activityId !== undefined ? body.activityId : current.activityId;
    if (body.activityId !== undefined) patch.activityId = body.activityId;
    if (body.attributes !== undefined || (body.activityId && body.activityId !== current.activityId)) {
      if (targetActivityId) {
        const [act] = await db.select({ sector: activities.sector }).from(activities).where(eq(activities.id, targetActivityId)).limit(1);
        if (!act) throw new ApiError(400, "INVALID_ACTIVITY", "Activité inconnue.");
        if (body.attributes !== undefined) {
          const { attributes, errors } = validateAttributes(
            act.sector as Sector,
            (current.itemType === "serial" ? "simple" : current.itemType) as CatalogItemType,
            body.attributes,
          );
          if (errors.length > 0) throw new ApiError(400, "INVALID_ATTRIBUTES", errors.join(" "));
          patch.attributes = attributes;
          patch.requiresPrescription = attributes.classe === "Sur ordonnance" || attributes.classe === "Contrôlé";
        }
      } else if (body.attributes !== undefined && Object.keys(body.attributes).length > 0) {
        throw new ApiError(400, "INVALID_ATTRIBUTES", "Rattachez d’abord l’article à une activité pour renseigner sa fiche métier.");
      }
    }
    if (body.consumeRecipe !== undefined) {
      if (current.itemType !== "recipe") throw new ApiError(400, "INVALID_ITEM", "Seuls les plats / recettes consomment des ingrédients.");
      patch.consumeRecipe = body.consumeRecipe;
    }
    if (body.name !== undefined) patch.name = body.name;
    if (body.categoryId !== undefined) patch.categoryId = body.categoryId;
    if (body.unit !== undefined) patch.unit = body.unit;
    if (body.sku !== undefined) patch.sku = body.sku;
    if (body.barcode !== undefined) patch.barcode = body.barcode;
    if (body.costUsdMinor !== undefined) patch.costUsdMinor = body.costUsdMinor;
    if (body.costCdfMinor !== undefined) patch.costCdfMinor = body.costCdfMinor;
    if (body.lowStockThreshold !== undefined) patch.lowStockThreshold = body.lowStockThreshold;
    if (body.isActive !== undefined) patch.isActive = body.isActive;
    if (body.taxFree !== undefined) patch.taxFree = body.taxFree;
    if (body.imageUrl !== undefined) patch.imageUrl = imageUrl;
    try {
      await db.update(products).set(patch).where(eq(products.id, productId));
    } catch (e) {
      if (String(e).includes("products_org_sku_uq")) {
        throw new ApiError(409, "SKU_EXISTS", "Cette référence SKU existe déjà.");
      }
      throw e;
    }

    // ADR-0018 D5: prices are independent per currency (never derived from
    // the other), each editable in place; a product may never end up with
    // zero prices — deactivate it instead.
    if (body.prices) {
      for (const [currency, amount] of Object.entries(body.prices) as [
        "USD" | "CDF",
        number | null | undefined,
      ][]) {
        if (amount === undefined) continue;
        if (amount === null) {
          await db
            .delete(productPrices)
            .where(
              and(
                eq(productPrices.productId, productId),
                eq(productPrices.currency, currency),
              ),
            );
        } else {
          await db
            .insert(productPrices)
            .values({
              productId,
              orgId,
              currency,
              amountMinor: amount,
              updatedBy: userId,
            })
            .onConflictDoUpdate({
              target: [productPrices.productId, productPrices.currency],
              set: { amountMinor: amount, updatedBy: userId, updatedAt: new Date() },
            });
        }
      }
      const count = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(productPrices)
        .where(eq(productPrices.productId, productId));
      if ((count[0]!.n ?? 0) === 0) {
        throw new ApiError(
          400,
          "PRICE_REQUIRED",
          "Un produit doit toujours avoir au moins un prix (désactivez-le sinon).",
        );
      }
    }
    // 0022 — price & cost history (append-only): one row per changed value.
    const history: Parameters<typeof recordPriceHistory>[3] = [];
    for (const [currency, amount] of Object.entries(body.prices ?? {}) as ["USD" | "CDF", number | null | undefined][]) {
      if (amount !== undefined) history.push({ productId, field: "price", currency, amountMinor: amount });
    }
    if (body.costUsdMinor !== undefined && body.costUsdMinor !== current.costUsdMinor) {
      history.push({ productId, field: "cost", currency: "USD", amountMinor: body.costUsdMinor });
    }
    if (body.costCdfMinor !== undefined && body.costCdfMinor !== current.costCdfMinor) {
      history.push({ productId, field: "cost", currency: "CDF", amountMinor: body.costCdfMinor });
    }
    await recordPriceHistory(db, orgId, userId, history);
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Produit modifié", detail: { productId, fields: Object.keys(body) } });
    return { ok: true };
  });
}

/**
 * ADR-0018 D8: hard delete only if the product has NO stock movements
 * (history must stay readable); the normal path is deactivation.
 */
export async function deleteProduct(headers: Headers, productId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.delete" });
    const movements = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(stockMovements)
      .where(eq(stockMovements.productId, productId))
      .limit(1);
    if ((movements[0]?.n ?? 0) > 0) {
      throw new ApiError(
        409,
        "HAS_MOVEMENTS",
        "Ce produit a un historique de stock : désactivez-le au lieu de le supprimer.",
      );
    }
    const rows = await db
      .delete(products)
      .where(eq(products.id, productId))
      .returning({ id: products.id });
    if (rows.length === 0) throw new ApiError(404, "NOT_FOUND", "Produit introuvable.");
    return { ok: true };
  });
}


const variantBody = z.object({
  name: z.string().min(1).max(80),
  sku: z.string().max(64).nullable().optional(),
  barcode: z.string().max(64).nullable().optional(),
  priceUsdMinor: z.number().int().positive().nullable().optional(),
  priceCdfMinor: z.number().int().positive().nullable().optional(),
  /** 0022 — structured attributes ({ taille: "M", couleur: "Rouge" }). */
  attributes: z.record(z.string().min(1).max(40), z.string().trim().min(1).max(40)).optional(),
  costUsdMinor: z.number().int().min(0).nullable().optional(),
  costCdfMinor: z.number().int().min(0).nullable().optional(),
  lowStockThreshold: z.number().int().min(0).max(1_000_000).nullable().optional(),
});

export async function createProductVariant(headers: Headers, productId: string, raw: unknown) {
  const body = variantBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.update" });
    const [parent] = await db.select({ id: products.id }).from(products).where(eq(products.id, productId)).limit(1);
    if (!parent) throw new ApiError(404, "NOT_FOUND", "Produit introuvable.");
    const id = uuidv7();
    await assertBarcodeFree(db, orgId, body.barcode);
    try {
      await db.insert(productVariants).values({
        id, orgId, productId, name: body.name, sku: body.sku || null, barcode: body.barcode || null,
        priceUsdMinor: body.priceUsdMinor ?? null, priceCdfMinor: body.priceCdfMinor ?? null,
        attributes: body.attributes ?? {}, costUsdMinor: body.costUsdMinor ?? null, costCdfMinor: body.costCdfMinor ?? null,
        lowStockThreshold: body.lowStockThreshold ?? null,
      });
      await db.insert(activityLog).values({ orgId, actorId: userId, action: "Variante ajoutée", detail: { productId, variantId: id, name: body.name } });
    } catch (e) {
      if (String(e).includes("product_variants_org_sku_uq")) throw new ApiError(409, "SKU_EXISTS", "Cette référence SKU existe déjà.");
      throw e;
    }
    return { id };
  });
}

export async function removeProductVariant(headers: Headers, variantId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.update" });
    const rows = await db.update(productVariants).set({ isActive: false }).where(eq(productVariants.id, variantId)).returning({ id: productVariants.id });
    if (!rows[0]) throw new ApiError(404, "NOT_FOUND", "Variante introuvable.");
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Variante supprimée", detail: { variantId } });
    return { ok: true };
  });
}
