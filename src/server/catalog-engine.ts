/**
 * 0022 — MULTI-ACTIVITY CATALOGUE ENGINE
 * (docs/SPECIFICATION-UX-MULTI-ACTIVITY-CATALOG.md).
 *
 * One company (org) → several activities (trades). One catalogue engine with
 * typed sector templates (src/lib/catalog-templates.ts) and typed extensions:
 * variants with their own stock, lots (FEFO, blocked when expired), exact
 * units & packagings, recipes, services, per-branch price/threshold, price &
 * cost history.
 *
 * Every function: validate (zod) → resolve active org → `authorize()` →
 * operate inside `withTenantDb` (RLS, ONE transaction). Stock changes ONLY
 * through ledger movements (ADR-0004/0018). Owner-only writes are enforced
 * here, server-side, by permission — never by the UI.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb, type TenantDb } from "../db/tenant";
import {
  activities,
  branchProductSettings,
  catalogPriceHistory,
  categories,
  productBatches,
  productPackagings,
  productPrices,
  productServiceDetails,
  productVariants,
  products,
  recipeComponents,
  serviceStaff,
  stockMovements,
} from "../db/schema/catalog";
import { branches } from "../db/schema/org";
import { activityLog, suppliers } from "../db/schema/sections";
import { organizations } from "../db/schema/org";
import { uuidv7 } from "../lib/uuid";
import { milliToBase, toMilli } from "../lib/catalog-units";
import {
  SECTOR_TEMPLATES,
  isItemTypeAllowed,
  sectorFromBusinessSector,
  validateAttributes,
  variantNameFromAttributes,
  type CatalogItemType,
  type Sector,
} from "../lib/catalog-templates";
import { ApiError, isUniqueViolation } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";
import { lockProduct } from "./inventory";
import {
  assertBarcodeFree,
  assertPackagingOf,
  assertVariantOf,
  batchPositions,
  loadStockProduct,
} from "./stock-scope";
import { validateImageDataUrl } from "./images";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const sectorSchema = z.enum(["clothing", "bar_restaurant", "pharmacy", "salon", "grocery", "general"]);
const itemTypeSchema = z.enum(["simple", "variant", "batch", "service", "recipe"]);
const minorPositive = z.number().int().positive().max(1_000_000_000_000);
const minorCost = z.number().int().min(0).max(1_000_000_000_000);
const qtyInput = z.union([z.number().positive().max(100_000_000), z.string().trim().min(1).max(20)]);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date au format AAAA-MM-JJ.");
const shortText = (max: number) => z.string().trim().min(1).max(max);

export const activityBody = z
  .object({
    sector: sectorSchema,
    name: shortText(80).optional(),
    withDefaultCategories: z.boolean().optional(),
  })
  .strict();

export const activityUpdateBody = z
  .object({
    name: shortText(80).optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();

const packagingInput = z
  .object({
    label: shortText(40),
    /** How many SALE units one packaging holds (1 casier = 20 bouteilles). */
    contains: qtyInput,
    barcode: z.string().trim().max(64).nullable().optional(),
    priceUsdMinor: minorPositive.nullable().optional(),
    priceCdfMinor: minorPositive.nullable().optional(),
    costUsdMinor: minorCost.nullable().optional(),
    costCdfMinor: minorCost.nullable().optional(),
    canSell: z.boolean().optional(),
  })
  .strict();

const variantInput = z
  .object({
    attributes: z.record(z.string().min(1).max(40), z.string().trim().min(1).max(40)),
    name: shortText(80).optional(),
    sku: z.string().trim().max(64).nullable().optional(),
    barcode: z.string().trim().max(64).nullable().optional(),
    priceUsdMinor: minorPositive.nullable().optional(),
    priceCdfMinor: minorPositive.nullable().optional(),
    costUsdMinor: minorCost.nullable().optional(),
    costCdfMinor: minorCost.nullable().optional(),
    initialQty: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

const recipeComponentInput = z
  .object({
    productId: z.string().uuid(),
    variantId: z.string().uuid().optional(),
    /** Quantity in the COMPONENT's base unit (g, ml, bouteille…). */
    qtyBase: z.number().int().min(1).max(100_000_000),
  })
  .strict();

export const recipeBody = z
  .object({
    consume: z.boolean(),
    components: z.array(recipeComponentInput).max(50),
  })
  .strict();

const lotInput = z
  .object({
    lotNumber: shortText(64),
    expiresOn: isoDate.optional(),
    manufacturedOn: isoDate.optional(),
  })
  .strict();

export const itemBody = z
  .object({
    activityId: z.string().uuid(),
    categoryId: z.string().uuid().nullable().optional(),
    itemType: itemTypeSchema,
    name: shortText(120),
    sku: z.string().trim().max(64).nullable().optional(),
    barcode: z.string().trim().max(64).nullable().optional(),
    imageUrl: z.string().max(2_000_000).nullable().optional(),
    attributes: z.record(z.string(), z.unknown()).optional(),
    unit: shortText(20).optional(),
    baseUnit: shortText(20).optional(),
    unitFactor: z.number().int().min(1).max(1_000_000).optional(),
    prices: z
      .object({ USD: minorPositive.optional(), CDF: minorPositive.optional() })
      .refine((p) => p.USD !== undefined || p.CDF !== undefined, {
        message: "Au moins un prix (USD ou CDF) est requis.",
      }),
    costUsdMinor: minorCost.nullable().optional(),
    costCdfMinor: minorCost.nullable().optional(),
    lowStockThreshold: z.number().int().min(0).max(1_000_000).nullable().optional(),
    taxFree: z.boolean().optional(),
    packagings: z.array(packagingInput).max(10).optional(),
    variants: z.array(variantInput).max(200).optional(),
    service: z
      .object({
        durationMinutes: z.number().int().min(1).max(1440).optional(),
        commissionBps: z.number().int().min(0).max(10_000).optional(),
        staffMemberIds: z.array(z.string().min(1).max(64)).max(50).optional(),
      })
      .strict()
      .optional(),
    recipe: recipeBody.optional(),
    initialStock: z
      .object({
        branchId: z.string().uuid(),
        /** Quantity in SALE units (or packagings when packagingIndex is set). */
        qty: qtyInput.optional(),
        packagingIndex: z.number().int().min(0).max(9).optional(),
        lot: lotInput.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const packagingBody = packagingInput;

export const branchSettingsBody = z
  .object({
    branchId: z.string().uuid(),
    priceUsdMinor: minorPositive.nullable().optional(),
    priceCdfMinor: minorPositive.nullable().optional(),
    lowStockThreshold: z.number().int().min(0).max(1_000_000).nullable().optional(),
  })
  .strict();

export const batchUpdateBody = z
  .object({
    action: z.enum(["block", "unblock"]),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

const receptionLine = z
  .object({
    productId: z.string().uuid(),
    variantId: z.string().uuid().optional(),
    packagingId: z.string().uuid().optional(),
    /** In SALE units, or in packagings when packagingId is set. */
    qty: qtyInput,
    /** Purchase cost of ONE received unit (packaging when set), minor units. */
    costMinor: minorCost.optional(),
    currency: z.enum(["USD", "CDF"]).optional(),
    lotNumber: shortText(64).optional(),
    expiresOn: isoDate.optional(),
    manufacturedOn: isoDate.optional(),
  })
  .strict()
  .refine((l) => l.costMinor === undefined || l.currency !== undefined, {
    message: "La devise du coût est obligatoire.",
    path: ["currency"],
  });

export const receptionBody = z
  .object({
    branchId: z.string().uuid(),
    supplierId: z.string().uuid().optional(),
    reference: shortText(120).optional(),
    /** Update the catalogue purchase cost from this reception (default true). */
    updateCosts: z.boolean().optional(),
    lines: z.array(receptionLine).min(1).max(100),
  })
  .strict();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseQtyMilli(input: number | string, label = "Quantité"): number {
  const milli = toMilli(input);
  if (milli === null) {
    throw new ApiError(400, "INVALID_QTY", `${label} invalide (nombre positif, 3 décimales maximum).`);
  }
  return milli;
}

/** Quantity typed in units worth `factor` base units → exact base units. */
export function toBaseQty(input: number | string, factor: number, unitLabel: string): number {
  const milli = parseQtyMilli(input);
  const base = milliToBase(milli, factor);
  if (base === null) {
    throw new ApiError(
      400,
      "INVALID_QTY",
      `Quantité trop précise pour l’unité « ${unitLabel} » (elle doit correspondre à un nombre entier d’unités de stock).`,
    );
  }
  return base;
}

async function assertBranchExists(db: TenantDb, branchId: string): Promise<void> {
  const rows = await db.select({ id: branches.id }).from(branches).where(eq(branches.id, branchId)).limit(1);
  if (rows.length === 0) throw new ApiError(404, "NOT_FOUND", "Succursale introuvable.");
}

async function loadActivity(db: TenantDb, activityId: string) {
  const [a] = await db.select().from(activities).where(eq(activities.id, activityId)).limit(1);
  if (!a) throw new ApiError(404, "NOT_FOUND", "Activité introuvable.");
  return a;
}

export async function recordPriceHistory(
  db: TenantDb,
  orgId: string,
  userId: string,
  rows: Array<{
    productId: string;
    variantId?: string | null;
    packagingId?: string | null;
    branchId?: string | null;
    field: "price" | "cost";
    currency: "USD" | "CDF";
    amountMinor: number | null;
  }>,
): Promise<void> {
  if (rows.length === 0) return;
  await db.insert(catalogPriceHistory).values(
    rows.map((r) => ({
      id: uuidv7(),
      orgId,
      productId: r.productId,
      variantId: r.variantId ?? null,
      packagingId: r.packagingId ?? null,
      branchId: r.branchId ?? null,
      field: r.field,
      currency: r.currency,
      amountMinor: r.amountMinor,
      changedBy: userId,
    })),
  );
}

/** Find-or-create a lot by number; an existing lot must not contradict dates. */
async function findOrCreateBatch(
  db: TenantDb,
  orgId: string,
  userId: string,
  productId: string,
  variantId: string | null,
  lot: { lotNumber: string; expiresOn?: string | undefined; manufacturedOn?: string | undefined },
): Promise<string> {
  const [existing] = await db
    .select()
    .from(productBatches)
    .where(and(eq(productBatches.productId, productId), eq(productBatches.lotNumber, lot.lotNumber)))
    .limit(1);
  if (existing) {
    if (lot.expiresOn && existing.expiresOn && existing.expiresOn !== lot.expiresOn) {
      throw new ApiError(
        409,
        "LOT_CONFLICT",
        `Le lot ${lot.lotNumber} existe déjà avec la péremption ${existing.expiresOn}.`,
      );
    }
    return existing.id;
  }
  if (lot.expiresOn && lot.expiresOn < new Date().toISOString().slice(0, 10)) {
    throw new ApiError(400, "LOT_EXPIRED", `Le lot ${lot.lotNumber} est déjà périmé : enregistrement refusé.`);
  }
  if (lot.manufacturedOn && lot.expiresOn && lot.expiresOn <= lot.manufacturedOn) {
    throw new ApiError(400, "INVALID_DATES", "La date de péremption doit suivre la date de fabrication.");
  }
  const id = uuidv7();
  await db.insert(productBatches).values({
    id,
    orgId,
    productId,
    variantId,
    lotNumber: lot.lotNumber,
    expiresOn: lot.expiresOn ?? null,
    manufacturedOn: lot.manufacturedOn ?? null,
    createdBy: userId,
  });
  return id;
}

// ---------------------------------------------------------------------------
// Activities
// ---------------------------------------------------------------------------

export async function listActivities(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.view" });
    const rows = await db.select().from(activities).orderBy(asc(activities.sortOrder), asc(activities.name));
    const counts = await db
      .select({ activityId: products.activityId, n: sql<number>`count(*)::int` })
      .from(products)
      .where(eq(products.isActive, true))
      .groupBy(products.activityId);
    const byActivity = new Map(counts.map((c) => [c.activityId ?? "none", Number(c.n)]));
    const [org] = await db
      .select({ businessSector: organizations.businessSector })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    return {
      activities: rows.map((a) => ({ ...a, productCount: byActivity.get(a.id) ?? 0 })),
      unclassifiedCount: byActivity.get("none") ?? 0,
      suggestedSector: sectorFromBusinessSector(org?.businessSector ?? null),
    };
  });
}

export async function createActivity(headers: Headers, raw: unknown) {
  const body = activityBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  const tpl = SECTOR_TEMPLATES[body.sector];
  const name = body.name ?? tpl.label;
  const id = uuidv7();
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "categories.manage" });
    const dup = await db
      .select({ id: activities.id })
      .from(activities)
      .where(sql`lower(${activities.name}) = lower(${name})`)
      .limit(1);
    if (dup.length > 0) throw new ApiError(409, "ACTIVITY_EXISTS", "Une activité porte déjà ce nom.");
    const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(activities)) as [{ n: number }];
    await db.insert(activities).values({ id, orgId, sector: body.sector, name, sortOrder: Number(n) });
    let createdCategories = 0;
    if (body.withDefaultCategories !== false) {
      for (const [i, catName] of tpl.defaultCategories.entries()) {
        const res = await db
          .insert(categories)
          .values({ id: uuidv7(), orgId, activityId: id, name: catName, sortOrder: i })
          .onConflictDoNothing()
          .returning({ id: categories.id });
        createdCategories += res.length;
      }
    }
    await db.insert(activityLog).values({
      orgId,
      actorId: userId,
      action: "Activité créée",
      detail: { activityId: id, sector: body.sector, name },
    });
    return { id, name, sector: body.sector, createdCategories };
  });
}

export async function updateActivity(headers: Headers, activityId: string, raw: unknown) {
  const body = activityUpdateBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "categories.manage" });
    await loadActivity(db, activityId);
    const patch: Partial<typeof activities.$inferInsert> = {};
    if (body.name !== undefined) {
      const dup = await db
        .select({ id: activities.id })
        .from(activities)
        .where(and(sql`lower(${activities.name}) = lower(${body.name})`, sql`${activities.id} <> ${activityId}`))
        .limit(1);
      if (dup.length > 0) throw new ApiError(409, "ACTIVITY_EXISTS", "Une activité porte déjà ce nom.");
      patch.name = body.name;
    }
    if (body.isActive !== undefined) patch.isActive = body.isActive;
    if (body.sortOrder !== undefined) patch.sortOrder = body.sortOrder;
    if (Object.keys(patch).length > 0) {
      await db.update(activities).set(patch).where(eq(activities.id, activityId));
    }
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Activité modifiée", detail: { activityId, fields: Object.keys(body) } });
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Item creation (the 6-step wizard posts here, ONE transaction)
// ---------------------------------------------------------------------------

export async function createItem(headers: Headers, raw: unknown) {
  const body = itemBody.parse(raw);
  const imageUrl = validateImageDataUrl(body.imageUrl ?? undefined);
  const { userId, orgId } = await requireActiveOrg(headers);
  const productId = uuidv7();

  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.create" });

    // 1. Activity → sector template.
    const activity = await loadActivity(db, body.activityId);
    if (!activity.isActive) throw new ApiError(409, "ACTIVITY_INACTIVE", "Cette activité est désactivée.");
    const sector = activity.sector as Sector;
    const itemType = body.itemType as CatalogItemType;
    if (!isItemTypeAllowed(sector, itemType)) {
      throw new ApiError(400, "ITEM_TYPE_NOT_ALLOWED", "Ce type d’article n’est pas proposé pour cette activité.");
    }

    // 2. Category must be shared or belong to the same activity.
    if (body.categoryId) {
      const [cat] = await db
        .select({ id: categories.id, activityId: categories.activityId })
        .from(categories)
        .where(eq(categories.id, body.categoryId))
        .limit(1);
      if (!cat) throw new ApiError(400, "INVALID_CATEGORY", "Catégorie inconnue.");
      if (cat.activityId && cat.activityId !== body.activityId) {
        throw new ApiError(400, "INVALID_CATEGORY", "Cette catégorie appartient à une autre activité.");
      }
    }

    // 3. Descriptive attributes validated against the template.
    const { attributes, errors } = validateAttributes(sector, itemType, body.attributes);
    if (errors.length > 0) throw new ApiError(400, "INVALID_ATTRIBUTES", errors.join(" "));
    const requiresPrescription =
      attributes.classe === "Sur ordonnance" || attributes.classe === "Contrôlé";

    // 4. Units: stock in base unit, sale unit = unitFactor base units.
    const isService = itemType === "service";
    const unitFactor = isService ? 1 : (body.unitFactor ?? 1);
    const unit = body.unit ?? (isService ? "prestation" : "pièce");
    const baseUnit = unitFactor > 1 ? body.baseUnit ?? null : body.baseUnit && body.baseUnit !== unit ? body.baseUnit : null;
    if (unitFactor > 1 && !baseUnit) {
      throw new ApiError(400, "INVALID_UNIT", "Indiquez l’unité de stock (ex. g) quand 1 unité de vente en contient plusieurs.");
    }
    if (itemType !== "variant" && body.variants?.length) {
      throw new ApiError(400, "INVALID_ITEM", "Seuls les articles « avec tailles / couleurs » ont des variantes.");
    }
    if (itemType === "variant" && !body.variants?.length) {
      throw new ApiError(400, "VARIANTS_REQUIRED", "Ajoutez au moins une variante (taille, couleur…).");
    }
    if (itemType !== "recipe" && body.recipe) {
      throw new ApiError(400, "INVALID_ITEM", "Seuls les plats / recettes ont des ingrédients.");
    }
    if (!isService && body.service) {
      throw new ApiError(400, "INVALID_ITEM", "Durée et commission concernent les services uniquement.");
    }
    if ((isService || itemType === "recipe") && (body.packagings?.length || body.initialStock)) {
      throw new ApiError(400, "INVALID_ITEM", "Un service ou un plat n’a pas de stock propre.");
    }

    // 5. Barcodes: unique in the request and across the org's catalogue.
    const codes = [
      body.barcode,
      ...(body.variants ?? []).map((v) => v.barcode),
      ...(body.packagings ?? []).map((p) => p.barcode),
    ].filter((c): c is string => typeof c === "string" && c.trim() !== "");
    if (new Set(codes).size !== codes.length) {
      throw new ApiError(409, "BARCODE_EXISTS", "Le même code-barres est saisi deux fois.");
    }
    for (const c of codes) await assertBarcodeFree(db, orgId, c);

    // 6. The product (core row).
    try {
      await db.insert(products).values({
        id: productId,
        orgId,
        name: body.name,
        categoryId: body.categoryId ?? null,
        kind: isService ? "service" : "product",
        unit,
        baseUnit,
        unitFactor,
        sku: body.sku || null,
        barcode: body.barcode || null,
        costUsdMinor: body.costUsdMinor ?? null,
        costCdfMinor: body.costCdfMinor ?? null,
        lowStockThreshold: body.lowStockThreshold ?? null,
        taxFree: body.taxFree ?? false,
        imageUrl,
        activityId: body.activityId,
        itemType,
        attributes,
        consumeRecipe: itemType === "recipe" ? (body.recipe?.consume ?? false) : false,
        requiresPrescription,
        trackExpiry: itemType === "batch",
        batchRequired: itemType === "batch",
      });
    } catch (e) {
      if (isUniqueViolation(e, "products_org_sku_uq")) {
        throw new ApiError(409, "SKU_EXISTS", "Cette référence SKU existe déjà.");
      }
      throw e;
    }

    // 7. Prices (independent per currency, ADR-0005) + history.
    const priceRows = (["USD", "CDF"] as const)
      .filter((c) => body.prices[c] !== undefined)
      .map((c) => ({ productId, orgId, currency: c, amountMinor: body.prices[c]!, updatedBy: userId }));
    await db.insert(productPrices).values(priceRows);
    await recordPriceHistory(db, orgId, userId, [
      ...priceRows.map((p) => ({ productId, field: "price" as const, currency: p.currency, amountMinor: p.amountMinor })),
      ...(body.costUsdMinor != null ? [{ productId, field: "cost" as const, currency: "USD" as const, amountMinor: body.costUsdMinor }] : []),
      ...(body.costCdfMinor != null ? [{ productId, field: "cost" as const, currency: "CDF" as const, amountMinor: body.costCdfMinor }] : []),
    ]);

    // 8. Packagings (exact conversion into base units).
    const packagingIds: string[] = [];
    const packagingFactors: number[] = [];
    for (const pk of body.packagings ?? []) {
      const factor = toBaseQty(pk.contains, unitFactor, unit);
      const id = uuidv7();
      try {
        await db.insert(productPackagings).values({
          id,
          orgId,
          productId,
          label: pk.label,
          factor,
          barcode: pk.barcode || null,
          priceUsdMinor: pk.priceUsdMinor ?? null,
          priceCdfMinor: pk.priceCdfMinor ?? null,
          costUsdMinor: pk.costUsdMinor ?? null,
          costCdfMinor: pk.costCdfMinor ?? null,
          canSell: pk.canSell ?? false,
        });
      } catch (e) {
        if (isUniqueViolation(e, "product_packagings_product_label_uq")) {
          throw new ApiError(409, "PACKAGING_EXISTS", `Le conditionnement « ${pk.label} » est saisi deux fois.`);
        }
        throw e;
      }
      packagingIds.push(id);
      packagingFactors.push(factor);
    }

    // 9. Variants (structured attributes; each combination its own stock).
    const axisOrder = SECTOR_TEMPLATES[sector].variantAxes.map((a) => a.id);
    const variantIds: string[] = [];
    const seenNames = new Set<string>();
    for (const v of body.variants ?? []) {
      const name = v.name ?? variantNameFromAttributes(v.attributes, axisOrder);
      if (!name) throw new ApiError(400, "INVALID_VARIANT", "Chaque variante doit avoir au moins un attribut.");
      if (seenNames.has(name.toLowerCase())) {
        throw new ApiError(409, "VARIANT_EXISTS", `La variante « ${name} » est saisie deux fois.`);
      }
      seenNames.add(name.toLowerCase());
      const id = uuidv7();
      try {
        await db.insert(productVariants).values({
          id,
          orgId,
          productId,
          name,
          attributes: v.attributes,
          sku: v.sku || null,
          barcode: v.barcode || null,
          priceUsdMinor: v.priceUsdMinor ?? null,
          priceCdfMinor: v.priceCdfMinor ?? null,
          costUsdMinor: v.costUsdMinor ?? null,
          costCdfMinor: v.costCdfMinor ?? null,
        });
      } catch (e) {
        if (isUniqueViolation(e, "product_variants_org_sku_uq")) {
          throw new ApiError(409, "SKU_EXISTS", `La référence SKU de « ${name} » existe déjà.`);
        }
        throw e;
      }
      variantIds.push(id);
    }

    // 10. Service extension (never any stock).
    if (isService) {
      await db.insert(productServiceDetails).values({
        productId,
        orgId,
        durationMinutes: body.service?.durationMinutes ?? null,
        commissionBps: body.service?.commissionBps ?? null,
      });
      const staff = [...new Set(body.service?.staffMemberIds ?? [])];
      if (staff.length > 0) {
        const { rows } = await db.execute(sql`
          select id from member where organization_id = ${orgId}
            and id in (${sql.join(staff.map((s) => sql`${s}`), sql`, `)})
        `);
        if (rows.length !== staff.length) {
          throw new ApiError(400, "INVALID_STAFF", "Un membre du personnel sélectionné n’appartient pas à l’entreprise.");
        }
        await db.insert(serviceStaff).values(staff.map((memberId) => ({ productId, orgId, memberId })));
      }
    }

    // 11. Recipe components.
    if (itemType === "recipe" && body.recipe) {
      await writeRecipe(db, orgId, productId, body.recipe.components);
    }

    // 12. Initial stock in the chosen branch (traced `purchase` movements).
    let initialMovements = 0;
    if (body.initialStock && !isService && itemType !== "recipe") {
      const init = body.initialStock;
      await authorize(db, { userId, permission: "inventory.adjust", branchId: init.branchId });
      await assertBranchExists(db, init.branchId);
      await lockProduct(db, orgId, productId);
      const reference = "Stock initial";
      if (itemType === "variant") {
        for (const [i, v] of (body.variants ?? []).entries()) {
          if (!v.initialQty) continue;
          await db.insert(stockMovements).values({
            id: uuidv7(),
            orgId,
            branchId: init.branchId,
            productId,
            variantId: variantIds[i]!,
            type: "purchase",
            qtyDelta: v.initialQty * unitFactor,
            reference,
            createdById: userId,
          });
          initialMovements++;
        }
      } else if (init.qty !== undefined) {
        const factor =
          init.packagingIndex !== undefined ? packagingFactors[init.packagingIndex] : unitFactor;
        if (factor === undefined) throw new ApiError(400, "INVALID_PACKAGING", "Conditionnement initial inconnu.");
        const qtyBase = toBaseQty(init.qty, factor, unit);
        let batchId: string | null = null;
        if (itemType === "batch") {
          if (!init.lot) throw new ApiError(400, "BATCH_REQUIRED", "Indiquez le numéro de lot et la péremption du stock initial.");
          batchId = await findOrCreateBatch(db, orgId, userId, productId, null, init.lot);
        }
        await db.insert(stockMovements).values({
          id: uuidv7(),
          orgId,
          branchId: init.branchId,
          productId,
          batchId,
          type: "purchase",
          qtyDelta: qtyBase,
          reference,
          createdById: userId,
        });
        initialMovements++;
      }
    }

    await db.insert(activityLog).values({
      orgId,
      actorId: userId,
      action: "Article créé",
      detail: { productId, name: body.name, itemType, activityId: body.activityId, variants: variantIds.length },
    });
    return { id: productId, variantIds, packagingIds, initialMovements };
  });
}

async function writeRecipe(
  db: TenantDb,
  orgId: string,
  productId: string,
  components: Array<z.infer<typeof recipeComponentInput>>,
): Promise<void> {
  const seen = new Set<string>();
  for (const c of components) {
    const key = `${c.productId}:${c.variantId ?? ""}`;
    if (seen.has(key)) throw new ApiError(400, "INVALID_RECIPE", "Un ingrédient apparaît deux fois.");
    seen.add(key);
    if (c.productId === productId) throw new ApiError(400, "INVALID_RECIPE", "Un plat ne peut pas être son propre ingrédient.");
    const comp = await loadStockProduct(db, orgId, c.productId);
    if (comp.kind === "service" || comp.itemType === "recipe") {
      throw new ApiError(400, "INVALID_RECIPE", `« ${comp.name} » ne peut pas servir d’ingrédient (service ou plat).`);
    }
    if (comp.itemType === "variant" && !c.variantId) {
      throw new ApiError(400, "INVALID_RECIPE", `Choisissez la variante de « ${comp.name} ».`);
    }
    if (c.variantId) await assertVariantOf(db, orgId, c.productId, c.variantId);
  }
  await db.delete(recipeComponents).where(eq(recipeComponents.productId, productId));
  if (components.length > 0) {
    await db.insert(recipeComponents).values(
      components.map((c) => ({
        id: uuidv7(),
        orgId,
        productId,
        componentProductId: c.productId,
        componentVariantId: c.variantId ?? null,
        qtyBase: c.qtyBase,
      })),
    );
  }
}

export async function setRecipe(headers: Headers, productId: string, raw: unknown) {
  const body = recipeBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.update" });
    const p = await loadStockProduct(db, orgId, productId);
    if (p.itemType !== "recipe") throw new ApiError(400, "INVALID_ITEM", "Cet article n’est pas un plat / une recette.");
    await writeRecipe(db, orgId, productId, body.components);
    await db.update(products).set({ consumeRecipe: body.consume, updatedAt: new Date() }).where(eq(products.id, productId));
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Recette modifiée", detail: { productId, components: body.components.length, consume: body.consume } });
    return { ok: true };
  });
}

export async function addPackaging(headers: Headers, productId: string, raw: unknown) {
  const body = packagingBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.update" });
    const p = await loadStockProduct(db, orgId, productId);
    if (p.kind === "service" || p.itemType === "recipe") {
      throw new ApiError(400, "INVALID_ITEM", "Un service ou un plat n’a pas de conditionnement.");
    }
    await assertBarcodeFree(db, orgId, body.barcode);
    const factor = toBaseQty(body.contains, p.unitFactor, p.unit);
    const id = uuidv7();
    try {
      await db.insert(productPackagings).values({
        id,
        orgId,
        productId,
        label: body.label,
        factor,
        barcode: body.barcode || null,
        priceUsdMinor: body.priceUsdMinor ?? null,
        priceCdfMinor: body.priceCdfMinor ?? null,
        costUsdMinor: body.costUsdMinor ?? null,
        costCdfMinor: body.costCdfMinor ?? null,
        canSell: body.canSell ?? false,
      });
    } catch (e) {
      if (isUniqueViolation(e, "product_packagings_product_label_uq")) {
        throw new ApiError(409, "PACKAGING_EXISTS", "Ce conditionnement existe déjà pour cet article.");
      }
      throw e;
    }
    await recordPriceHistory(db, orgId, userId, [
      ...(body.priceUsdMinor != null ? [{ productId, packagingId: id, field: "price" as const, currency: "USD" as const, amountMinor: body.priceUsdMinor }] : []),
      ...(body.priceCdfMinor != null ? [{ productId, packagingId: id, field: "price" as const, currency: "CDF" as const, amountMinor: body.priceCdfMinor }] : []),
    ]);
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Conditionnement ajouté", detail: { productId, packagingId: id, label: body.label, factor } });
    return { id, factor };
  });
}

export async function setBranchSettings(headers: Headers, productId: string, raw: unknown) {
  const body = branchSettingsBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.update" });
    await loadStockProduct(db, orgId, productId);
    await assertBranchExists(db, body.branchId);
    const values = {
      orgId,
      branchId: body.branchId,
      productId,
      priceUsdMinor: body.priceUsdMinor ?? null,
      priceCdfMinor: body.priceCdfMinor ?? null,
      lowStockThreshold: body.lowStockThreshold ?? null,
      updatedBy: userId,
      updatedAt: new Date(),
    };
    await db
      .insert(branchProductSettings)
      .values(values)
      .onConflictDoUpdate({
        target: [branchProductSettings.branchId, branchProductSettings.productId],
        set: {
          priceUsdMinor: values.priceUsdMinor,
          priceCdfMinor: values.priceCdfMinor,
          lowStockThreshold: values.lowStockThreshold,
          updatedBy: userId,
          updatedAt: values.updatedAt,
        },
      });
    await recordPriceHistory(db, orgId, userId, [
      { productId, branchId: body.branchId, field: "price", currency: "USD", amountMinor: values.priceUsdMinor },
      { productId, branchId: body.branchId, field: "price", currency: "CDF", amountMinor: values.priceCdfMinor },
    ]);
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Item detail
// ---------------------------------------------------------------------------

export async function getItem(headers: Headers, productId: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const role = await authorize(db, { userId, permission: "products.view" });
    const [p] = await db.select().from(products).where(eq(products.id, productId)).limit(1);
    if (!p) throw new ApiError(404, "NOT_FOUND", "Article introuvable.");
    const [prices, variants, packagings, branchRows, settings] = await Promise.all([
      db.select().from(productPrices).where(eq(productPrices.productId, productId)),
      db.select().from(productVariants).where(eq(productVariants.productId, productId)).orderBy(asc(productVariants.createdAt)),
      db.select().from(productPackagings).where(and(eq(productPackagings.productId, productId), eq(productPackagings.isActive, true))),
      db.select({ id: branches.id, name: branches.name }).from(branches),
      db.select().from(branchProductSettings).where(eq(branchProductSettings.productId, productId)),
    ]);

    const { rows: stockRows } = await db.execute(sql`
      select branch_id::text as branch_id, variant_id::text as variant_id, batch_id::text as batch_id,
             sum(qty_delta)::bigint as qty
      from stock_movements where org_id = ${orgId} and product_id = ${productId}
      group by branch_id, variant_id, batch_id
    `);
    const stock = (stockRows as Array<{ branch_id: string; variant_id: string | null; batch_id: string | null; qty: string | number }>).map((r) => ({
      branchId: r.branch_id,
      variantId: r.variant_id,
      batchId: r.batch_id,
      qty: Number(r.qty),
    }));
    const branchName = new Map(branchRows.map((b) => [b.id, b.name]));
    const perBranch = branchRows.map((b) => ({
      branchId: b.id,
      branchName: b.name,
      qtyBase: stock.filter((s) => s.branchId === b.id).reduce((a, s) => a + s.qty, 0),
      settings: settings.find((s) => s.branchId === b.id) ?? null,
    }));

    const batches = p.itemType === "batch"
      ? await db.select().from(productBatches).where(eq(productBatches.productId, productId)).orderBy(asc(productBatches.expiresOn))
      : [];

    let service: { durationMinutes: number | null; commissionBps: number | null; staffMemberIds: string[] } | null = null;
    if (p.kind === "service") {
      const [d] = await db.select().from(productServiceDetails).where(eq(productServiceDetails.productId, productId)).limit(1);
      const staff = await db.select({ memberId: serviceStaff.memberId }).from(serviceStaff).where(eq(serviceStaff.productId, productId));
      service = { durationMinutes: d?.durationMinutes ?? null, commissionBps: d?.commissionBps ?? null, staffMemberIds: staff.map((s) => s.memberId) };
    }

    const recipe = p.itemType === "recipe" ? await recipeView(db, orgId, productId, branchRows.map((b) => b.id)) : null;

    const canSeeHistory = role === "owner" || role === "admin";
    const history = canSeeHistory
      ? await db.select().from(catalogPriceHistory).where(eq(catalogPriceHistory.productId, productId)).orderBy(desc(catalogPriceHistory.createdAt)).limit(30)
      : [];

    return {
      ...p,
      imageUrl: undefined,
      hasImage: p.imageUrl !== null,
      priceUsdMinor: prices.find((x) => x.currency === "USD")?.amountMinor ?? null,
      priceCdfMinor: prices.find((x) => x.currency === "CDF")?.amountMinor ?? null,
      variants: variants.map((v) => ({
        ...v,
        stock: branchRows.map((b) => ({
          branchId: b.id,
          qtyBase: stock.filter((s) => s.branchId === b.id && s.variantId === v.id).reduce((a, s) => a + s.qty, 0),
        })),
      })),
      packagings,
      perBranch,
      batches: batches.map((b) => ({
        ...b,
        stock: stock
          .filter((s) => s.batchId === b.id)
          .reduce<Array<{ branchId: string; branchName: string; qtyBase: number }>>((acc, s) => {
            const row = acc.find((x) => x.branchId === s.branchId);
            if (row) row.qtyBase += s.qty;
            else acc.push({ branchId: s.branchId, branchName: branchName.get(s.branchId) ?? "—", qtyBase: s.qty });
            return acc;
          }, []),
      })),
      service,
      recipe,
      history,
    };
  });
}

/** Recipe components with theoretical cost per portion and portions available. */
async function recipeView(db: TenantDb, orgId: string, productId: string, branchIds: string[]) {
  const comps = await db
    .select({
      componentProductId: recipeComponents.componentProductId,
      componentVariantId: recipeComponents.componentVariantId,
      qtyBase: recipeComponents.qtyBase,
      name: products.name,
      itemType: products.itemType,
      unit: products.unit,
      baseUnit: products.baseUnit,
      unitFactor: products.unitFactor,
      costUsdMinor: products.costUsdMinor,
      costCdfMinor: products.costCdfMinor,
    })
    .from(recipeComponents)
    .innerJoin(products, eq(products.id, recipeComponents.componentProductId))
    .where(eq(recipeComponents.productId, productId));

  const cost = (cur: "USD" | "CDF") => {
    let total = 0;
    for (const c of comps) {
      const unitCost = cur === "USD" ? c.costUsdMinor : c.costCdfMinor;
      if (unitCost == null) return null;
      total += (unitCost * c.qtyBase) / c.unitFactor;
    }
    return comps.length ? Math.round(total) : null;
  };

  const availability: Array<{ branchId: string; portions: number }> = [];
  for (const branchId of branchIds) {
    let portions = Number.POSITIVE_INFINITY;
    for (const c of comps) {
      const { rows } = await db.execute(sql`
        select coalesce(sum(qty_delta), 0)::bigint as qty from stock_movements
        where org_id = ${orgId} and branch_id = ${branchId} and product_id = ${c.componentProductId}
          ${c.componentVariantId && c.itemType === "variant" ? sql`and variant_id = ${c.componentVariantId}` : sql``}
      `);
      const have = Number((rows[0] as { qty?: string | number } | undefined)?.qty ?? 0);
      portions = Math.min(portions, Math.floor(Math.max(0, have) / c.qtyBase));
    }
    availability.push({ branchId, portions: comps.length ? portions : 0 });
  }

  return {
    components: comps,
    theoreticalCostUsdMinor: cost("USD"),
    theoreticalCostCdfMinor: cost("CDF"),
    availability,
  };
}

// ---------------------------------------------------------------------------
// Barcode lookup (scan → find, or quick-create)
// ---------------------------------------------------------------------------

export async function lookupBarcode(headers: Headers, query: URLSearchParams) {
  const code = (query.get("code") ?? "").trim();
  if (!code || code.length > 64) throw new ApiError(400, "INVALID_BARCODE", "Code-barres manquant ou invalide.");
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.view" });
    const { rows } = await db.execute(sql`
      select 'product' as kind, p.id::text as product_id, null::text as variant_id, null::text as packaging_id, p.name as name
        from products p where p.org_id = ${orgId} and p.barcode = ${code} and p.is_active
      union all
      select 'variant', v.product_id::text, v.id::text, null, p.name || ' · ' || v.name
        from product_variants v join products p on p.id = v.product_id
        where v.org_id = ${orgId} and v.barcode = ${code} and v.is_active and p.is_active
      union all
      select 'packaging', k.product_id::text, null, k.id::text, p.name || ' · ' || k.label
        from product_packagings k join products p on p.id = k.product_id
        where k.org_id = ${orgId} and k.barcode = ${code} and k.is_active and p.is_active
      limit 2
    `);
    const list = rows as Array<{ kind: string; product_id: string; variant_id: string | null; packaging_id: string | null; name: string }>;
    if (list.length === 0) return { match: null, code };
    const m = list[0]!;
    return {
      code,
      ambiguous: list.length > 1,
      match: { kind: m.kind, productId: m.product_id, variantId: m.variant_id, packagingId: m.packaging_id, name: m.name },
    };
  });
}

// ---------------------------------------------------------------------------
// Lots
// ---------------------------------------------------------------------------

export async function listBatches(headers: Headers, query: URLSearchParams) {
  const productId = query.get("productId");
  const branchId = query.get("branchId");
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "inventory.view" });
    const { rows } = await db.execute(sql`
      select b.id::text as id, b.product_id::text as product_id, p.name as product_name, p.unit, p.unit_factor,
             b.lot_number, b.expires_on::text as expires_on, b.manufactured_on::text as manufactured_on,
             b.blocked_at, b.blocked_reason,
             (b.expires_on is not null and b.expires_on < current_date) as expired,
             (b.expires_on - current_date) as days_left,
             sm.branch_id::text as branch_id, br.name as branch_name,
             coalesce(sum(sm.qty_delta), 0)::bigint as qty
      from product_batches b
      join products p on p.id = b.product_id
      left join stock_movements sm on sm.batch_id = b.id and sm.org_id = b.org_id
        ${branchId ? sql`and sm.branch_id = ${branchId}` : sql``}
      left join branches br on br.id = sm.branch_id
      where b.org_id = ${orgId}
        ${productId ? sql`and b.product_id = ${productId}` : sql``}
      group by b.id, p.name, p.unit, p.unit_factor, sm.branch_id, br.name
      order by b.expires_on asc nulls last, p.name, b.lot_number
      limit 500
    `);
    return (rows as Array<Record<string, unknown>>).map((r) => {
      const expired = Boolean(r.expired);
      const blocked = r.blocked_at !== null;
      const daysLeft = r.days_left === null || r.days_left === undefined ? null : Number(r.days_left);
      return {
        id: String(r.id),
        productId: String(r.product_id),
        productName: String(r.product_name),
        unit: String(r.unit),
        unitFactor: Number(r.unit_factor),
        lotNumber: String(r.lot_number),
        expiresOn: (r.expires_on as string | null) ?? null,
        manufacturedOn: (r.manufactured_on as string | null) ?? null,
        blockedReason: (r.blocked_reason as string | null) ?? null,
        branchId: (r.branch_id as string | null) ?? null,
        branchName: (r.branch_name as string | null) ?? null,
        qtyBase: Number(r.qty),
        daysLeft,
        status: blocked ? "blocked" : expired ? "expired" : daysLeft !== null && daysLeft <= 30 ? "expiring" : "ok",
      };
    });
  });
}

export async function updateBatch(headers: Headers, batchId: string, raw: unknown) {
  const body = batchUpdateBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "products.update" });
    const [b] = await db.select().from(productBatches).where(eq(productBatches.id, batchId)).limit(1);
    if (!b) throw new ApiError(404, "NOT_FOUND", "Lot introuvable.");
    await db
      .update(productBatches)
      .set(
        body.action === "block"
          ? { blockedAt: new Date(), blockedReason: body.reason, blockedBy: userId }
          : { blockedAt: null, blockedReason: null, blockedBy: null },
      )
      .where(eq(productBatches.id, batchId));
    await db.insert(activityLog).values({
      orgId,
      actorId: userId,
      action: body.action === "block" ? "Lot bloqué" : "Lot débloqué",
      detail: { batchId, productId: b.productId, lotNumber: b.lotNumber, reason: body.reason },
    });
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Quick supply reception (qty, cost, lot and supplier in one step)
// ---------------------------------------------------------------------------

export async function receiveStock(headers: Headers, raw: unknown) {
  const body = receptionBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  const reference = body.reference ?? `REC-${uuidv7().slice(-8)}`;
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "inventory.adjust", branchId: body.branchId });
    await assertBranchExists(db, body.branchId);
    if (body.supplierId) {
      const s = await db.select({ id: suppliers.id }).from(suppliers).where(eq(suppliers.id, body.supplierId)).limit(1);
      if (s.length === 0) throw new ApiError(404, "NOT_FOUND", "Fournisseur introuvable.");
    }
    const productIds = [...new Set(body.lines.map((l) => l.productId))].sort();
    for (const pid of productIds) await lockProduct(db, orgId, pid);

    let movements = 0;
    for (const line of body.lines) {
      const p = await loadStockProduct(db, orgId, line.productId);
      if (p.kind === "service" || p.itemType === "recipe") {
        throw new ApiError(409, "SERVICE_NO_STOCK", `« ${p.name} » n’a pas de stock propre (service ou plat).`);
      }
      let variantId: string | null = null;
      if (p.itemType === "variant") {
        if (!line.variantId) throw new ApiError(400, "VARIANT_REQUIRED", `Choisissez la variante de « ${p.name} ».`);
        await assertVariantOf(db, orgId, p.id, line.variantId);
        variantId = line.variantId;
      } else if (line.variantId) {
        await assertVariantOf(db, orgId, p.id, line.variantId);
      }
      const packaging = line.packagingId ? await assertPackagingOf(db, orgId, p.id, line.packagingId) : null;
      const factor = packaging ? packaging.factor : p.unitFactor;
      const qtyBase = toBaseQty(line.qty, factor, packaging?.label ?? p.unit);

      let batchId: string | null = null;
      if (p.itemType === "batch") {
        if (!line.lotNumber) throw new ApiError(400, "BATCH_REQUIRED", `Numéro de lot obligatoire pour « ${p.name} ».`);
        if (!line.expiresOn) throw new ApiError(400, "EXPIRY_REQUIRED", `Date de péremption obligatoire pour « ${p.name} ».`);
        if (line.expiresOn < new Date().toISOString().slice(0, 10)) {
          throw new ApiError(400, "LOT_EXPIRED", `Le lot ${line.lotNumber} est déjà périmé : réception refusée.`);
        }
        batchId = await findOrCreateBatch(db, orgId, userId, p.id, variantId, {
          lotNumber: line.lotNumber,
          expiresOn: line.expiresOn,
          manufacturedOn: line.manufacturedOn,
        });
      }

      await db.insert(stockMovements).values({
        id: uuidv7(),
        orgId,
        branchId: body.branchId,
        productId: p.id,
        variantId: line.variantId ?? null,
        batchId,
        supplierId: body.supplierId ?? null,
        type: "purchase",
        qtyDelta: qtyBase,
        reference,
        reason: packaging ? `${String(line.qty)} ${packaging.label}` : null,
        createdById: userId,
      });
      movements++;

      // Cost per SALE unit = cost of one received unit × unitFactor / factor.
      if (line.costMinor !== undefined && line.currency && body.updateCosts !== false) {
        const perSaleUnit = Math.round((line.costMinor * p.unitFactor) / factor);
        const col = line.currency === "USD" ? "costUsdMinor" : "costCdfMinor";
        if (variantId) {
          await db.update(productVariants).set({ [col]: perSaleUnit }).where(eq(productVariants.id, variantId));
        } else {
          await db.update(products).set({ [col]: perSaleUnit, updatedAt: new Date() }).where(eq(products.id, p.id));
        }
        await recordPriceHistory(db, orgId, userId, [
          { productId: p.id, variantId, field: "cost", currency: line.currency, amountMinor: perSaleUnit },
        ]);
      }
    }

    await db.insert(activityLog).values({
      orgId,
      actorId: userId,
      action: "Réception de marchandises",
      detail: { reference, branchId: body.branchId, supplierId: body.supplierId ?? null, lines: body.lines.length },
    });
    return { reference, movements };
  });
}

// ---------------------------------------------------------------------------
// Read helpers used by listProducts (POS / catalogue)
// ---------------------------------------------------------------------------

/** Stock per (product, variant) — optionally for one branch. */
export async function variantStockMap(db: TenantDb, orgId: string, branchId?: string | null) {
  const { rows } = await db.execute(sql`
    select product_id::text as product_id, variant_id::text as variant_id, sum(qty_delta)::bigint as qty
    from stock_movements
    where org_id = ${orgId} and variant_id is not null
      ${branchId ? sql`and branch_id = ${branchId}` : sql``}
    group by product_id, variant_id
  `);
  const map = new Map<string, number>();
  for (const r of rows as Array<{ variant_id: string; qty: string | number }>) map.set(r.variant_id, Number(r.qty));
  return map;
}

/** Sellable packagings of the given products. */
export async function packagingsFor(db: TenantDb, productIds: string[]) {
  if (productIds.length === 0) return new Map<string, Array<typeof productPackagings.$inferSelect>>();
  const rows = await db
    .select()
    .from(productPackagings)
    .where(and(inArray(productPackagings.productId, productIds), eq(productPackagings.isActive, true)));
  const map = new Map<string, Array<typeof productPackagings.$inferSelect>>();
  for (const r of rows) {
    const list = map.get(r.productId) ?? [];
    list.push(r);
    map.set(r.productId, list);
  }
  return map;
}

/** Valid (sellable) lot quantity per product, for batch items. */
export async function sellableBatchQty(db: TenantDb, orgId: string, productId: string, branchId: string) {
  const positions = await batchPositions(db, orgId, branchId, productId);
  return positions.filter((p) => !p.blocked && !p.expired).reduce((a, p) => a + p.qty, 0);
}
