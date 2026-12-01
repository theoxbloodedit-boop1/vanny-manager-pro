import { and, desc, eq, lte, or, isNull, gte } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { promotions, products } from "../db/schema";
import { activityLog } from "../db/schema/sections";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";

const bodySchema = z.object({
  name: z.string().min(1).max(100),
  kind: z.enum(["percent", "fixed"]),
  value: z.number().int().positive().max(999_999_999),
  currency: z.enum(["USD", "CDF"]).nullable().optional(),
  productId: z.string().uuid().nullable().optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
}).refine((b) => b.kind !== "percent" || b.value <= 100, { message: "Le pourcentage doit être entre 1 et 100." })
  .refine((b) => (b.kind === "fixed") === Boolean(b.currency), { message: "Une remise fixe doit préciser USD ou CDF; un pourcentage n’a pas de devise." })
  .refine((b) => !b.startsAt || !b.endsAt || new Date(b.endsAt) > new Date(b.startsAt), { message: "La fin doit être après le début." });

export async function listActivePromotions(headers: Headers, currency: "USD" | "CDF") {
  const { userId, orgId } = await requireActiveOrg(headers);
  const now = new Date();
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "sales.create" });
    return db.select({ id: promotions.id, name: promotions.name, kind: promotions.kind, currency: promotions.currency, value: promotions.value, productId: promotions.productId })
      .from(promotions)
      .where(and(eq(promotions.isActive, true), or(eq(promotions.kind, "percent"), eq(promotions.currency, currency)), or(isNull(promotions.startsAt), lte(promotions.startsAt, now)), or(isNull(promotions.endsAt), gte(promotions.endsAt, now))))
      .orderBy(desc(promotions.createdAt));
  });
}

export async function listPromotions(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "promotions.manage" });
    return db.select().from(promotions).orderBy(desc(promotions.createdAt));
  });
}

export async function createPromotion(headers: Headers, raw: unknown) {
  const body = bodySchema.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "promotions.manage" });
    if (body.productId) {
      const [product] = await db.select({ id: products.id }).from(products).where(eq(products.id, body.productId)).limit(1);
      if (!product) throw new ApiError(404, "NOT_FOUND", "Produit introuvable.");
    }
    const id = uuidv7();
    await db.insert(promotions).values({ id, orgId, name: body.name, kind: body.kind, value: body.value, productId: body.productId ?? null, currency: body.kind === "fixed" ? body.currency! : null, startsAt: body.startsAt ? new Date(body.startsAt) : null, endsAt: body.endsAt ? new Date(body.endsAt) : null, createdBy: userId });
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Promotion créée", detail: { promotionId: id, name: body.name, kind: body.kind, value: body.value } });
    return { id };
  });
}

export async function deletePromotion(headers: Headers, id: string) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "promotions.manage" });
    const rows = await db.delete(promotions).where(eq(promotions.id, id)).returning({ id: promotions.id });
    if (!rows[0]) throw new ApiError(404, "NOT_FOUND", "Promotion introuvable.");
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Promotion supprimée", detail: { promotionId: id } });
    return { ok: true };
  });
}

/** Compute a promotion discount on eligible line totals (minor units). */
export function calculatePromotionDiscount(promo: { id: string; name: string; kind: string; currency: string | null; value: number; productId: string | null }, currency: "USD" | "CDF", lines: Array<{ productId?: string | undefined; qty: number; unitPriceMinor: number }>) {
  if (promo.kind === "fixed" && promo.currency !== currency) throw new ApiError(400, "PROMOTION_CURRENCY", "La devise de la promotion ne correspond pas à la vente.");
  const eligible = lines.filter((line) => !promo.productId || line.productId === promo.productId);
  const eligibleTotal = eligible.reduce((sum, line) => sum + line.qty * line.unitPriceMinor, 0);
  if (!eligibleTotal) throw new ApiError(400, "PROMOTION_NOT_APPLICABLE", "La promotion ne s’applique à aucun article du panier.");
  const discountMinor = promo.kind === "percent" ? Math.floor(eligibleTotal * promo.value / 100) : Math.min(eligibleTotal, promo.value);
  return { id: promo.id, name: promo.name, discountMinor };
}
