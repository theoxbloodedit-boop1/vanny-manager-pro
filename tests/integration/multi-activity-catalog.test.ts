import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool, getTenantPool } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { acceptInvitation, createBranch, grantBranchAccess, inviteMember } from "../../src/server/members";
import { takeCapturedMails } from "../../src/server/email";
import {
  createCategory,
  createProduct,
  createProductVariant,
  listCategories,
  listProducts,
  updateProduct,
} from "../../src/server/catalog";
import { listStock, recordMovement } from "../../src/server/inventory";
import { cancelSale, createSale, refundSale } from "../../src/server/sales";
import { reportsOverview } from "../../src/server/reports";
import { createSupplier } from "../../src/server/sections";
import {
  addPackaging,
  createActivity,
  createItem,
  getItem,
  listActivities,
  listBatches,
  lookupBarcode,
  receiveStock,
  setBranchSettings,
  setRecipe,
  updateActivity,
  updateBatch,
} from "../../src/server/catalog-engine";

/**
 * 0022 — MULTI-ACTIVITY CATALOGUE on a REAL PostgreSQL server (RLS FORCE,
 * non-owner tenant role). One test per acceptance criterion of
 * docs/SPECIFICATION-UX-MULTI-ACTIVITY-CATALOG.md §9.
 */

const TEST_SECRET = "catalog-integration-secret-not-for-prod-0123456789";
const { APP_URL, AUTH_URL } = urlsFor("catalog");
let admin: Pool;

async function signup(name: string, email: string) {
  const res = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const { user } = (await res.json()) as { user: { id: string } };
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  const mail = takeCapturedMails().filter((m) => m.to === email).pop();
  if (!mail?.token) throw new Error(`no verification mail for ${email}`);
  await getAuth().api.verifyEmail({ query: { token: mail.token } });
  return { headers: new Headers({ cookie }), userId: user.id };
}

let owner: Headers;
let seller: Headers;
let other: Headers;
let orgId: string;
let centre: string;
let lubum: string;
let otherBranch: string;
let actClothing: string;
let actBar: string;
let actPharma: string;
let actSalon: string;
let actGrocery: string;

async function sell(h: Headers, branchId: string, items: unknown[], currency: "USD" | "CDF" = "CDF") {
  return createSale(h, { branchId, currency, paymentMethod: "cash", items });
}

async function movementsOf(productId: string) {
  const { rows } = await admin.query(
    `SELECT type, qty_delta, variant_id, batch_id, branch_id FROM stock_movements WHERE product_id = $1 ORDER BY created_at, id`,
    [productId],
  );
  return rows as Array<{ type: string; qty_delta: number; variant_id: string | null; batch_id: string | null; branch_id: string }>;
}

async function qty(productId: string, branchId: string, extra = "") {
  const { rows } = await admin.query(
    `SELECT COALESCE(SUM(qty_delta),0)::int AS q FROM stock_movements WHERE product_id = $1 AND branch_id = $2 ${extra}`,
    [productId, branchId],
  );
  return Number(rows[0].q);
}

beforeAll(async () => {
  admin = await startPostgres("catalog");
  admin.on("error", () => {});
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MAIL_TRANSPORT = "capture";
  getTenantPool().on("error", () => {});
  void getAuth();

  const o = await signup("Grace Owner", "grace.owner@katanga.cd");
  owner = o.headers;
  const on = await runOnboarding(owner, {
    name: "Groupe Katanga",
    slug: "groupe-katanga",
    sector: "boutique",
    baseCurrency: "CDF",
    timezone: "Africa/Lubumbashi",
    firstBranchName: "Centre",
  });
  orgId = on.orgId;
  centre = on.branchId;
  lubum = (await createBranch(owner, { name: "Lubumbashi" })).branchId;
  await grantBranchAccess(owner, { branchId: lubum, userId: o.userId });

  const s = await signup("Sam Seller", "sam.seller@katanga.cd");
  seller = s.headers;
  const inv = await inviteMember(owner, { email: "sam.seller@katanga.cd", role: "seller", branchIds: [centre, lubum] });
  await acceptInvitation(seller, { invitationId: inv.invitationId });

  const b = await signup("Other Owner", "other@ailleurs.cd");
  other = b.headers;
  otherBranch = (await runOnboarding(other, {
    name: "Ailleurs SARL",
    slug: "ailleurs-sarl",
    sector: "bar",
    baseCurrency: "USD",
    firstBranchName: "Unique",
  })).branchId;
}, 240_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

// ---------------------------------------------------------------------------

describe("AC-1 — plusieurs activités dans une même entreprise", () => {
  it("crée Habillement + Bar/Resto + Pharmacie + Salon + Épicerie, chacune avec ses catégories", async () => {
    actClothing = (await createActivity(owner, { sector: "clothing", name: "Boutique Mode" })).id;
    actBar = (await createActivity(owner, { sector: "bar_restaurant" })).id;
    actPharma = (await createActivity(owner, { sector: "pharmacy" })).id;
    actSalon = (await createActivity(owner, { sector: "salon" })).id;
    actGrocery = (await createActivity(owner, { sector: "grocery" })).id;
    const list = await listActivities(owner);
    expect(list.activities.map((a) => a.sector).sort()).toEqual(
      ["bar_restaurant", "clothing", "grocery", "pharmacy", "salon"],
    );
    expect(list.suggestedSector).toBe("clothing");
    const cats = await listCategories(owner);
    expect(cats.filter((c) => c.activityId === actClothing).map((c) => c.name)).toContain("Chaussures");
    expect(cats.filter((c) => c.activityId === actBar).map((c) => c.name)).toContain("Bières");
  });

  it("le même nom de catégorie peut exister dans deux activités, pas deux fois dans la même", async () => {
    await createCategory(owner, { name: "Divers", activityId: actClothing });
    await createCategory(owner, { name: "Divers", activityId: actBar });
    await expect(createCategory(owner, { name: "Divers", activityId: actBar })).rejects.toMatchObject({ status: 409, code: "CATEGORY_EXISTS" });
  });

  it("nom d'activité en double → 409 ; renommer et désactiver fonctionne", async () => {
    await expect(createActivity(owner, { sector: "clothing", name: "boutique mode" })).rejects.toMatchObject({ status: 409 });
    const tmp = await createActivity(owner, { sector: "general", name: "Temporaire", withDefaultCategories: false });
    await updateActivity(owner, tmp.id, { name: "Dépôt", isActive: false });
    const list = await listActivities(owner);
    expect(list.activities.find((a) => a.id === tmp.id)).toMatchObject({ name: "Dépôt", isActive: false });
  });

  it("un type d'article non proposé par le métier est refusé (pas de plat en pharmacie)", async () => {
    await expect(
      createItem(owner, { activityId: actPharma, itemType: "recipe", name: "X", prices: { CDF: 100 } }),
    ).rejects.toMatchObject({ status: 400, code: "ITEM_TYPE_NOT_ALLOWED" });
  });
});

describe("AC-2/3 — habillement : tailles, pointures et stock par variante", () => {
  let shoe: string;
  let shoeVariants: string[];

  it("crée un modèle avec pointures × couleurs, stock initial par variante", async () => {
    const res = await createItem(owner, {
      activityId: actClothing,
      itemType: "variant",
      name: "Basket Air Max 90",
      attributes: { marque: "Nike", modele: "Air Max 90", genre: "Homme" },
      prices: { CDF: 120_000, USD: 4500 },
      costCdfMinor: 70_000,
      variants: [
        { attributes: { pointure: "42", couleur: "Noir" }, barcode: "AM90-42-N", initialQty: 5 },
        { attributes: { pointure: "43", couleur: "Noir" }, barcode: "AM90-43-N", initialQty: 3 },
        { attributes: { pointure: "42", couleur: "Blanc" }, initialQty: 2, priceCdfMinor: 125_000 },
      ],
      initialStock: { branchId: centre },
    });
    shoe = res.id;
    shoeVariants = res.variantIds;
    expect(res.variantIds).toHaveLength(3);
    const item = await getItem(owner, shoe);
    expect(item.variants.map((v) => v.name)).toEqual(["42 · Noir", "43 · Noir", "42 · Blanc"]);
    expect(item.attributes).toMatchObject({ marque: "Nike", modele: "Air Max 90" });
  });

  it("crée aussi un vêtement à tailles (S/M/L)", async () => {
    const res = await createItem(owner, {
      activityId: actClothing,
      itemType: "variant",
      name: "T-shirt coton",
      prices: { CDF: 15_000 },
      variants: ["S", "M", "L"].map((t) => ({ attributes: { taille: t, couleur: "Blanc" }, initialQty: 4 })),
      initialStock: { branchId: centre },
    });
    const item = await getItem(owner, res.id);
    expect(item.variants.map((v) => v.name)).toEqual(["S · Blanc", "M · Blanc", "L · Blanc"]);
  });

  it("une vente ne diminue QUE la variante vendue", async () => {
    await sell(seller, centre, [{ productId: shoe, variantId: shoeVariants[0], name: "Air Max 42 Noir", qty: 2, unitPriceMinor: 120_000 }]);
    expect(await qty(shoe, centre, `AND variant_id = '${shoeVariants[0]}'`)).toBe(3);
    expect(await qty(shoe, centre, `AND variant_id = '${shoeVariants[1]}'`)).toBe(3);
    expect(await qty(shoe, centre, `AND variant_id = '${shoeVariants[2]}'`)).toBe(2);
    const stock = await listStock(owner, new URLSearchParams({ branchId: centre }));
    const row = stock.find((r) => r.variantId === shoeVariants[0]);
    expect(row).toMatchObject({ qty: 3, variantName: "42 · Noir" });
  });

  it("variante obligatoire ; stock de la variante (pas du modèle) contrôlé ; prix de variante appliqué", async () => {
    await expect(sell(seller, centre, [{ productId: shoe, name: "Air Max", qty: 1, unitPriceMinor: 120_000 }]))
      .rejects.toMatchObject({ status: 400, code: "VARIANT_REQUIRED" });
    // 8 paires au total, mais seulement 2 en 42 Blanc.
    await expect(sell(seller, centre, [{ productId: shoe, variantId: shoeVariants[2], name: "AM 42 B", qty: 3, unitPriceMinor: 125_000 }]))
      .rejects.toMatchObject({ status: 409, code: "INSUFFICIENT_STOCK" });
    // Le vendeur au prix catalogue sur une variante à prix propre = dérogation → 403.
    await expect(sell(seller, centre, [{ productId: shoe, variantId: shoeVariants[2], name: "AM 42 B", qty: 1, unitPriceMinor: 120_000 }]))
      .rejects.toMatchObject({ status: 403 });
    await sell(seller, centre, [{ productId: shoe, variantId: shoeVariants[2], name: "AM 42 B", qty: 1, unitPriceMinor: 125_000 }]);
  });

  it("l'annulation remet le stock dans LA variante vendue", async () => {
    const sale = await sell(owner, centre, [{ productId: shoe, variantId: shoeVariants[1], name: "AM 43", qty: 1, unitPriceMinor: 120_000 }]);
    expect(await qty(shoe, centre, `AND variant_id = '${shoeVariants[1]}'`)).toBe(2);
    await cancelSale(owner, sale.saleId);
    expect(await qty(shoe, centre, `AND variant_id = '${shoeVariants[1]}'`)).toBe(3);
  });

  it("transfert par variante entre succursales", async () => {
    const { transferStock } = await import("../../src/server/inventory");
    await transferStock(owner, { fromBranchId: centre, toBranchId: lubum, items: [{ productId: shoe, variantId: shoeVariants[1], qty: 2 }] });
    expect(await qty(shoe, centre, `AND variant_id = '${shoeVariants[1]}'`)).toBe(1);
    expect(await qty(shoe, lubum, `AND variant_id = '${shoeVariants[1]}'`)).toBe(2);
    await expect(
      transferStock(owner, { fromBranchId: centre, toBranchId: lubum, items: [{ productId: shoe, qty: 1 }] }),
    ).rejects.toMatchObject({ code: "VARIANT_REQUIRED" });
  });
});

describe("AC-4 — bar : achat en casiers, vente à la bouteille", () => {
  let primus: string;
  let casier: string;
  let supplierId: string;

  it("1 casier = 20 bouteilles ; réception de 10 casiers = 200 bouteilles (fournisseur + coût)", async () => {
    const res = await createItem(owner, {
      activityId: actBar,
      itemType: "simple",
      name: "Primus 65 cl",
      attributes: { volume: "65 cl", contenant: "Bouteille" },
      unit: "bouteille",
      prices: { CDF: 2500 },
      packagings: [{ label: "casier", contains: 20, barcode: "CASIER-PRIMUS", canSell: true, priceCdfMinor: 45_000 }],
    });
    primus = res.id;
    casier = res.packagingIds[0]!;
    supplierId = (await createSupplier(owner, { name: "Bralima Lubumbashi" }))!.id;
    const rec = await receiveStock(owner, {
      branchId: centre,
      supplierId,
      lines: [{ productId: primus, packagingId: casier, qty: 10, costMinor: 32_000, currency: "CDF" }],
    });
    expect(rec.movements).toBe(1);
    expect(await qty(primus, centre)).toBe(200);
    const mv = await movementsOf(primus);
    expect(mv[0]).toMatchObject({ type: "purchase", qty_delta: 200 });
    const { rows } = await admin.query(`SELECT supplier_id, cost_cdf FROM (SELECT sm.supplier_id, p.cost_cdf_minor AS cost_cdf FROM stock_movements sm JOIN products p ON p.id = sm.product_id WHERE sm.product_id = $1) x`, [primus]);
    expect(rows[0].supplier_id).toBe(supplierId);
    expect(Number(rows[0].cost_cdf)).toBe(1600); // 32 000 / 20 bouteilles
  });

  it("vente de 3 bouteilles → 197 ; vente d'un casier entier → 177", async () => {
    await sell(seller, centre, [{ productId: primus, name: "Primus", qty: 3, unitPriceMinor: 2500 }]);
    expect(await qty(primus, centre)).toBe(197);
    const s = await sell(seller, centre, [{ productId: primus, packagingId: casier, name: "Primus casier", qty: 1, unitPriceMinor: 45_000 }]);
    expect(s.totalMinor).toBe(45_000);
    expect(await qty(primus, centre)).toBe(177);
    const { rows } = await admin.query(`SELECT qty_base, unit_label, line_cost_minor FROM sales_items WHERE sale_id = $1`, [s.saleId]);
    expect(rows[0]).toMatchObject({ unit_label: "casier" });
    expect(Number(rows[0].qty_base)).toBe(20);
    expect(Number(rows[0].line_cost_minor)).toBe(32_000);
  });

  it("conditionnement en double → 409 PACKAGING_EXISTS (pas d'erreur 500)", async () => {
    await expect(addPackaging(owner, primus, { label: "casier", contains: 24 }))
      .rejects.toMatchObject({ status: 409, code: "PACKAGING_EXISTS" });
    const pack = await addPackaging(owner, primus, { label: "pack de 6", contains: 6 });
    expect(pack.id).toBeTruthy();
  });

  it("une demi-bouteille est refusée (conversion exacte)", async () => {
    await expect(sell(seller, centre, [{ productId: primus, name: "Primus", qty: 1.5, unitPriceMinor: 2500 }]))
      .rejects.toMatchObject({ status: 400, code: "INVALID_QTY" });
  });

  it("scan du code-barres du casier → retrouvé ; code déjà pris → refusé", async () => {
    const hit = await lookupBarcode(seller, new URLSearchParams({ code: "CASIER-PRIMUS" }));
    expect(hit.match).toMatchObject({ kind: "packaging", productId: primus, packagingId: casier });
    const miss = await lookupBarcode(seller, new URLSearchParams({ code: "INCONNU-123" }));
    expect(miss.match).toBeNull();
    await expect(createProduct(owner, { name: "Doublon", barcode: "CASIER-PRIMUS", prices: { CDF: 1 } }))
      .rejects.toMatchObject({ status: 409, code: "BARCODE_EXISTS" });
    await expect(createItem(owner, { activityId: actBar, itemType: "simple", name: "Doublon 2", barcode: "AM90-42-N", prices: { CDF: 1 } }))
      .rejects.toMatchObject({ status: 409, code: "BARCODE_EXISTS" });
  });

  it("AC-9 — produit partagé : stocks distincts par succursale + prix par succursale", async () => {
    await receiveStock(owner, { branchId: lubum, lines: [{ productId: primus, qty: 48 }] });
    expect(await qty(primus, centre)).toBe(177);
    expect(await qty(primus, lubum)).toBe(48);
    await setBranchSettings(owner, primus, { branchId: lubum, priceCdfMinor: 2800, lowStockThreshold: 60 });
    // À Lubumbashi le prix standard est 2 800 : le vendeur y vend sans dérogation…
    await sell(seller, lubum, [{ productId: primus, name: "Primus", qty: 2, unitPriceMinor: 2800 }]);
    // … et l'ancien prix catalogue y devient une dérogation (403 pour un vendeur).
    await expect(sell(seller, lubum, [{ productId: primus, name: "Primus", qty: 1, unitPriceMinor: 2500 }]))
      .rejects.toMatchObject({ status: 403 });
    // Au Centre, le prix catalogue reste la référence.
    await sell(seller, centre, [{ productId: primus, name: "Primus", qty: 1, unitPriceMinor: 2500 }]);
    const stock = await listStock(owner, new URLSearchParams());
    const lub = stock.find((r) => r.productId === primus && r.branchId === lubum)!;
    expect(lub).toMatchObject({ qty: 46, lowStockThreshold: 60, lowStock: true });
    const cen = stock.find((r) => r.productId === primus && r.branchId === centre)!;
    expect(cen.qty).toBe(176);
  });
});

describe("AC-5 — restaurant : un plat consomme ses ingrédients", () => {
  let viande: string;
  let pain: string;
  let brochette: string;
  let firstSale: string;

  it("ingrédients au kg (stock en g) et à la pièce ; plat avec recette activée", async () => {
    viande = (await createItem(owner, {
      activityId: actBar, itemType: "simple", name: "Viande de bœuf",
      unit: "kg", baseUnit: "g", unitFactor: 1000, prices: { CDF: 18_000 }, costCdfMinor: 12_000,
    })).id;
    pain = (await createItem(owner, {
      activityId: actBar, itemType: "simple", name: "Pain", unit: "pièce", prices: { CDF: 500 }, costCdfMinor: 200,
    })).id;
    await receiveStock(owner, { branchId: centre, lines: [{ productId: viande, qty: "5" }, { productId: pain, qty: 20 }] });
    expect(await qty(viande, centre)).toBe(5000);
    brochette = (await createItem(owner, {
      activityId: actBar, itemType: "recipe", name: "Brochette de bœuf", unit: "portion",
      prices: { CDF: 6000 },
      recipe: { consume: true, components: [{ productId: viande, qtyBase: 200 }, { productId: pain, qtyBase: 1 }] },
    })).id;
    const item = await getItem(owner, brochette);
    // Coût théorique : 200 g × 12 000/1000 + 1 × 200 = 2 600 CDF.
    expect(item.recipe?.theoreticalCostCdfMinor).toBe(2600);
    expect(item.recipe?.availability.find((a) => a.branchId === centre)?.portions).toBe(20);
  });

  it("vendre 2 brochettes consomme 400 g de viande et 2 pains (mouvements « consumption »)", async () => {
    const s = await sell(seller, centre, [{ productId: brochette, name: "Brochette", qty: 2, unitPriceMinor: 6000 }]);
    firstSale = s.saleId;
    expect(await qty(viande, centre)).toBe(4600);
    expect(await qty(pain, centre)).toBe(18);
    expect((await movementsOf(viande)).at(-1)).toMatchObject({ type: "consumption", qty_delta: -400 });
    expect(await movementsOf(brochette)).toHaveLength(0); // le plat n'a pas de stock propre
    const { rows } = await admin.query(`SELECT unit_cost_minor, line_cost_minor FROM sales_items WHERE sale_id = $1`, [firstSale]);
    expect(Number(rows[0].line_cost_minor)).toBe(5200);
  });

  it("ingrédient insuffisant → la vente est refusée, rien n'est écrit", async () => {
    await expect(sell(seller, centre, [{ productId: brochette, name: "Brochette", qty: 19, unitPriceMinor: 6000 }]))
      .rejects.toMatchObject({ status: 409, code: "INSUFFICIENT_STOCK" });
    expect(await qty(pain, centre)).toBe(18);
  });

  it("l'annulation restitue les ingrédients ; consommation désactivée = aucun mouvement", async () => {
    await cancelSale(owner, firstSale);
    expect(await qty(viande, centre)).toBe(5000);
    expect(await qty(pain, centre)).toBe(20);
    await setRecipe(owner, brochette, { consume: false, components: [{ productId: viande, qtyBase: 200 }, { productId: pain, qtyBase: 1 }] });
    await sell(seller, centre, [{ productId: brochette, name: "Brochette", qty: 1, unitPriceMinor: 6000 }]);
    expect(await qty(viande, centre)).toBe(5000);
  });

  it("un plat ne reçoit pas de stock direct", async () => {
    await expect(recordMovement(owner, { type: "purchase", branchId: centre, productId: brochette, qty: 5 }))
      .rejects.toMatchObject({ status: 409, code: "RECIPE_NO_STOCK" });
  });
});

describe("AC-6 — pharmacie : plusieurs lots, FEFO, lots périmés bloqués", () => {
  let para: string;
  let lotIds: Record<string, string>;

  it("fiche métier : DCI, dosage et forme obligatoires", async () => {
    await expect(createItem(owner, {
      activityId: actPharma, itemType: "batch", name: "Paracétamol 500", prices: { CDF: 3000 },
      attributes: { dosage: "500 mg", forme: "Comprimé" },
    })).rejects.toMatchObject({ status: 400, code: "INVALID_ATTRIBUTES" });
    await expect(createItem(owner, {
      activityId: actPharma, itemType: "batch", name: "Paracétamol 500", prices: { CDF: 3000 },
      attributes: { dci: "Paracétamol", dosage: "500 mg", forme: "Bonbon" },
    })).rejects.toMatchObject({ status: 400, code: "INVALID_ATTRIBUTES" });
    para = (await createItem(owner, {
      activityId: actPharma, itemType: "batch", name: "Paracétamol 500", unit: "boîte", prices: { CDF: 3000 },
      attributes: { dci: "Paracétamol", dosage: "500 mg", forme: "Comprimé", classe: "Libre", laboratoire: "Pharmakina" },
      initialStock: { branchId: centre, qty: 10, lot: { lotNumber: "L1", expiresOn: "2031-01-01" } },
    })).id;
  });

  it("réception multi-lots (n° de lot + péremption obligatoires, lot déjà périmé refusé)", async () => {
    await expect(receiveStock(owner, { branchId: centre, lines: [{ productId: para, qty: 5 }] }))
      .rejects.toMatchObject({ code: "BATCH_REQUIRED" });
    await expect(receiveStock(owner, { branchId: centre, lines: [{ productId: para, qty: 5, lotNumber: "OLD", expiresOn: "2020-01-01" }] }))
      .rejects.toMatchObject({ code: "LOT_EXPIRED" });
    await receiveStock(owner, {
      branchId: centre,
      lines: [
        { productId: para, qty: 5, lotNumber: "L2", expiresOn: "2030-06-01", manufacturedOn: "2028-06-01" },
        { productId: para, qty: 10, lotNumber: "L3", expiresOn: "2032-01-01" },
      ],
    });
    // L3 devient périmé (simulation du temps qui passe).
    await admin.query(`UPDATE product_batches SET expires_on = '2020-01-01' WHERE lot_number = 'L3'`);
    const lots = await listBatches(owner, new URLSearchParams({ productId: para }));
    lotIds = Object.fromEntries(lots.map((l) => [l.lotNumber, l.id]));
    expect(lots.find((l) => l.lotNumber === "L3")?.status).toBe("expired");
    expect(lots.find((l) => l.lotNumber === "L1")?.qtyBase).toBe(10);
  });

  it("FEFO : la vente prend d'abord le lot qui expire le plus tôt (L2), jamais le lot périmé", async () => {
    await sell(seller, centre, [{ productId: para, name: "Paracétamol", qty: 7, unitPriceMinor: 3000 }]);
    expect(await qty(para, centre, `AND batch_id = '${lotIds.L2}'`)).toBe(0);
    expect(await qty(para, centre, `AND batch_id = '${lotIds.L1}'`)).toBe(8);
    expect(await qty(para, centre, `AND batch_id = '${lotIds.L3}'`)).toBe(10);
  });

  it("stock vendable insuffisant : le lot périmé ne compte pas", async () => {
    await expect(sell(seller, centre, [{ productId: para, name: "Paracétamol", qty: 9, unitPriceMinor: 3000 }]))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/périmés ou bloqués/) });
    const list = await listProducts(owner, new URLSearchParams({ q: "Paracétamol" }));
    expect(list[0]).toMatchObject({ totalStock: 18, unusableStock: 10 });
  });

  it("blocage manuel d'un lot (Owner) ; retrait du lot périmé tracé avec motif", async () => {
    await expect(updateBatch(seller, lotIds.L1!, { action: "block", reason: "Rappel fabricant" })).rejects.toMatchObject({ status: 403 });
    await updateBatch(owner, lotIds.L1!, { action: "block", reason: "Rappel fabricant" });
    await expect(sell(seller, centre, [{ productId: para, name: "Paracétamol", qty: 1, unitPriceMinor: 3000 }]))
      .rejects.toMatchObject({ status: 409 });
    await updateBatch(owner, lotIds.L1!, { action: "unblock", reason: "Rappel levé" });
    await sell(seller, centre, [{ productId: para, name: "Paracétamol", qty: 1, unitPriceMinor: 3000 }]);

    await expect(recordMovement(owner, { type: "expiry", branchId: centre, productId: para, qty: 10, batchId: lotIds.L3 }))
      .rejects.toBeTruthy(); // motif obligatoire
    await recordMovement(owner, { type: "expiry", branchId: centre, productId: para, qty: 10, batchId: lotIds.L3, reason: "Destruction lot périmé PV n°12" });
    expect(await qty(para, centre, `AND batch_id = '${lotIds.L3}'`)).toBe(0);
    const mv = (await movementsOf(para)).at(-1)!;
    expect(mv).toMatchObject({ type: "expiry", qty_delta: -10, batch_id: lotIds.L3 });
  });

  it("le remboursement remet chaque boîte dans son lot d'origine", async () => {
    const s = await sell(owner, centre, [{ productId: para, name: "Paracétamol", qty: 2, unitPriceMinor: 3000 }]);
    expect(await qty(para, centre, `AND batch_id = '${lotIds.L1}'`)).toBe(5);
    await refundSale(owner, s.saleId);
    expect(await qty(para, centre, `AND batch_id = '${lotIds.L1}'`)).toBe(7);
  });

  it("classe « Sur ordonnance » marque l'article comme réglementé", async () => {
    const res = await createItem(owner, {
      activityId: actPharma, itemType: "batch", name: "Amoxicilline 500", prices: { CDF: 8000 },
      attributes: { dci: "Amoxicilline", dosage: "500 mg", forme: "Gélule", classe: "Sur ordonnance" },
    });
    expect((await getItem(owner, res.id)).requiresPrescription).toBe(true);
  });
});

describe("AC-7 — salon : un service ne crée aucun mouvement de stock", () => {
  it("service avec durée, commission et personnel ; vendu sans mouvement", async () => {
    const { rows } = await admin.query(`SELECT id FROM member WHERE organization_id = $1`, [orgId]);
    const res = await createItem(owner, {
      activityId: actSalon, itemType: "service", name: "Tresses africaines",
      attributes: { type_prestation: "Tresses" }, prices: { CDF: 25_000 },
      service: { durationMinutes: 180, commissionBps: 1500, staffMemberIds: rows.map((r) => r.id as string) },
    });
    const item = await getItem(owner, res.id);
    expect(item.kind).toBe("service");
    expect(item.service).toMatchObject({ durationMinutes: 180, commissionBps: 1500 });
    const s = await sell(seller, centre, [{ productId: res.id, name: "Tresses", qty: 1, unitPriceMinor: 25_000 }]);
    expect(s.totalMinor).toBe(25_000);
    expect(await movementsOf(res.id)).toHaveLength(0);
    // Annuler une vente de service ne crée pas de stock non plus.
    await cancelSale(owner, s.saleId);
    expect(await movementsOf(res.id)).toHaveLength(0);
  });

  it("un service ne peut recevoir ni stock ni conditionnement", async () => {
    const res = await createItem(owner, { activityId: actSalon, itemType: "service", name: "Coupe homme", attributes: { type_prestation: "Barbier" }, prices: { CDF: 5000 } });
    await expect(recordMovement(owner, { type: "purchase", branchId: centre, productId: res.id, qty: 1 }))
      .rejects.toMatchObject({ code: "SERVICE_NO_STOCK" });
    await expect(addPackaging(owner, res.id, { label: "carton", contains: 2 })).rejects.toMatchObject({ code: "INVALID_ITEM" });
  });
});

describe("AC-8 — épicerie : sac de 50 kg vendu au kg", () => {
  let riz: string;
  let sac: string;

  it("1 sac = 50 kg = 50 000 g ; réception d'un sac", async () => {
    const res = await createItem(owner, {
      activityId: actGrocery, itemType: "simple", name: "Riz parfumé",
      unit: "kg", baseUnit: "g", unitFactor: 1000,
      attributes: { marque: "Tilda", poids_variable: true },
      prices: { CDF: 2000 },
      packagings: [{ label: "sac 50 kg", contains: 50 }],
    });
    riz = res.id;
    sac = res.packagingIds[0]!;
    await receiveStock(owner, { branchId: centre, lines: [{ productId: riz, packagingId: sac, qty: 1, costMinor: 75_000, currency: "CDF" }] });
    expect(await qty(riz, centre)).toBe(50_000);
    const item = await getItem(owner, riz);
    expect(item.costCdfMinor).toBe(1500); // 75 000 / 50 kg
  });

  it("vente de 1,5 kg → reste 48,5 kg ; total exact 3 000 CDF", async () => {
    const s = await sell(seller, centre, [{ productId: riz, name: "Riz", qty: "1,5", unitPriceMinor: 2000 }]);
    expect(s.totalMinor).toBe(3000);
    expect(await qty(riz, centre)).toBe(48_500);
    const list = await listProducts(owner, new URLSearchParams({ q: "Riz parfumé" }));
    expect(list[0]!.totalStock).toBe(48.5);
    const { rows } = await admin.query(`SELECT qty_decimal, qty_base, line_cost_minor FROM sales_items WHERE sale_id = $1`, [s.saleId]);
    expect(rows[0].qty_decimal).toBe("1.500");
    expect(Number(rows[0].qty_base)).toBe(1500);
    expect(Number(rows[0].line_cost_minor)).toBe(2250);
  });

  it("poids variable 1,235 kg accepté ; 4 décimales refusées", async () => {
    const s = await sell(seller, centre, [{ productId: riz, name: "Riz", qty: 1.235, unitPriceMinor: 2000 }]);
    expect(s.totalMinor).toBe(2470);
    expect(await qty(riz, centre)).toBe(47_265);
    await expect(sell(seller, centre, [{ productId: riz, name: "Riz", qty: "0.0005", unitPriceMinor: 2000 }]))
      .rejects.toMatchObject({ code: "INVALID_QTY" });
  });

  it("perte tracée (motif obligatoire) en kg", async () => {
    await recordMovement(owner, { type: "loss", branchId: centre, productId: riz, qty: "0.265", reason: "Sac percé, rongeurs" });
    expect(await qty(riz, centre)).toBe(47_000);
  });
});

describe("AC-10 — un vendeur ne peut pas modifier le catalogue (403 serveur)", () => {
  it("toutes les écritures catalogue sont refusées au vendeur", async () => {
    const [anyProduct] = await listProducts(seller, new URLSearchParams());
    const pid = anyProduct!.id;
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ["createActivity", () => createActivity(seller, { sector: "general", name: "Pirate" })],
      ["createItem", () => createItem(seller, { activityId: actGrocery, itemType: "simple", name: "X", prices: { CDF: 1 } })],
      ["createProduct", () => createProduct(seller, { name: "X", prices: { CDF: 1 } })],
      ["updateProduct", () => updateProduct(seller, pid, { name: "Renommé" })],
      ["createProductVariant", () => createProductVariant(seller, pid, { name: "XL" })],
      ["addPackaging", () => addPackaging(seller, pid, { label: "palette", contains: 100 })],
      ["setBranchSettings", () => setBranchSettings(seller, pid, { branchId: centre, priceCdfMinor: 1 })],
      ["receiveStock", () => receiveStock(seller, { branchId: centre, lines: [{ productId: pid, qty: 1 }] })],
      ["createCategory", () => createCategory(seller, { name: "Pirate" })],
    ];
    for (const [name, run] of attempts) {
      const err = await run().then(() => null, (e: unknown) => e);
      expect({ name, status: (err as { status?: number } | null)?.status }).toEqual({ name, status: 403 });
    }
  });

  it("le vendeur consulte le catalogue, la fiche, les variantes et le stock (lecture seule)", async () => {
    const list = await listProducts(seller, new URLSearchParams({ activityId: actClothing }));
    expect(list.every((p) => p.activityId === actClothing)).toBe(true);
    const shoe = list.find((p) => p.name.startsWith("Basket"))!;
    expect(shoe.variants.length).toBe(3);
    expect(shoe.variants[0]!.stock).not.toBeNull();
    await expect(getItem(seller, shoe.id)).resolves.toBeTruthy();
    await expect(listStock(seller, new URLSearchParams())).resolves.toBeInstanceOf(Array);
    expect((await getItem(seller, shoe.id)).history).toEqual([]); // historique des prix réservé à l'Owner
  });
});

describe("AC-11 — rapports USD et CDF séparés", () => {
  it("le CA USD ne contient que les ventes USD, le CA CDF que les ventes CDF", async () => {
    const before = await reportsOverview(owner, new URLSearchParams({ period: "all" }));
    const p = await createProduct(owner, { name: "Gadget USD", prices: { USD: 1000 }, costUsdMinor: 400 });
    await recordMovement(owner, { type: "purchase", branchId: centre, productId: p.id, qty: 5 });
    await sell(owner, centre, [{ productId: p.id, name: "Gadget", qty: 2, unitPriceMinor: 1000 }], "USD");
    const after = await reportsOverview(owner, new URLSearchParams({ period: "all" }));
    const rb = (before as { revenue: { USD: number; CDF: number } }).revenue;
    const ra = (after as { revenue: { USD: number; CDF: number } }).revenue;
    expect(ra.USD - rb.USD).toBe(2000);
    expect(ra.CDF).toBe(rb.CDF);
    // Valeur du stock : le riz (47 000 g à 1 500 CDF/kg) compte 70 500 CDF, pas 70 500 000.
    const sv = (after as { stockValue: { USD: number; CDF: number } }).stockValue;
    expect(sv.CDF).toBeLessThan(5_000_000);
    expect(sv.USD).toBe(3 * 400);
  });
});

describe("AC-12 — l'existant continue de fonctionner", () => {
  it("produit ancien (sans activité) : achat, vente, annulation identiques", async () => {
    const p = await createProduct(owner, { name: "Savon ancien", prices: { CDF: 1000 } });
    await recordMovement(owner, { type: "purchase", branchId: centre, productId: p.id, qty: 10 });
    const s = await sell(seller, centre, [{ productId: p.id, name: "Savon", qty: 2, unitPriceMinor: 1000 }]);
    expect(await qty(p.id, centre)).toBe(8);
    await cancelSale(owner, s.saleId);
    expect(await qty(p.id, centre)).toBe(10);
    const list = await listProducts(owner, new URLSearchParams({ q: "Savon ancien" }));
    expect(list[0]).toMatchObject({ itemType: "simple", unitFactor: 1, activityId: null, totalStock: 10 });
  });

  it("ancien produit à variantes (mode simple) : stock partagé au niveau produit, comme avant", async () => {
    const p = await createProduct(owner, { name: "Chemise ancienne", prices: { CDF: 9000 } });
    const v = await createProductVariant(owner, p.id, { name: "Taille M" });
    await recordMovement(owner, { type: "purchase", branchId: centre, productId: p.id, qty: 4 });
    await sell(seller, centre, [{ productId: p.id, variantId: v.id, name: "Chemise M", qty: 3, unitPriceMinor: 9000 }]);
    expect(await qty(p.id, centre)).toBe(1);
  });

  it("une vente legacy (lignes sans qty_base, sans mouvement référencé) s'annule encore", async () => {
    const p = await createProduct(owner, { name: "Article historique", prices: { CDF: 500 } });
    await recordMovement(owner, { type: "purchase", branchId: centre, productId: p.id, qty: 3 });
    const s = await sell(owner, centre, [{ productId: p.id, name: "Hist", qty: 1, unitPriceMinor: 500 }]);
    // Simule une vente d'avant 0022 : mouvement sans référence, ligne sans qty_base.
    await admin.query(`ALTER TABLE stock_movements DISABLE TRIGGER stock_movements_append_only`);
    await admin.query(`UPDATE stock_movements SET reference = NULL WHERE reference = $1`, [s.saleId]);
    await admin.query(`ALTER TABLE stock_movements ENABLE TRIGGER stock_movements_append_only`);
    await admin.query(`UPDATE sales_items SET qty_base = NULL WHERE sale_id = $1`, [s.saleId]);
    await cancelSale(owner, s.saleId);
    expect(await qty(p.id, centre)).toBe(3);
  });
});

describe("Sécurité — isolation entre entreprises et registres append-only", () => {
  it("l'entreprise B ne voit ni les activités, ni les articles, ni les lots de A", async () => {
    const list = await listActivities(other);
    expect(list.activities).toHaveLength(0);
    const [aProduct] = await listProducts(owner, new URLSearchParams({ q: "Paracétamol" }));
    await expect(getItem(other, aProduct!.id)).rejects.toMatchObject({ status: 404 });
    expect(await listBatches(other, new URLSearchParams())).toHaveLength(0);
    await expect(receiveStock(other, { branchId: otherBranch, lines: [{ productId: aProduct!.id, qty: 1 }] }))
      .rejects.toMatchObject({ status: 404 });
    await expect(createItem(other, { activityId: actGrocery, itemType: "simple", name: "Vol", prices: { USD: 1 } }))
      .rejects.toMatchObject({ status: 404 });
    const hit = await lookupBarcode(other, new URLSearchParams({ code: "CASIER-PRIMUS" }));
    expect(hit.match).toBeNull();
  });

  it("l'historique des prix est append-only (même pour le propriétaire du schéma)", async () => {
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM catalog_price_history WHERE org_id = $1`, [orgId]);
    expect(rows[0].n).toBeGreaterThan(5);
    await expect(admin.query(`UPDATE catalog_price_history SET amount_minor = 1`)).rejects.toThrow(/append-only/);
    await expect(admin.query(`DELETE FROM catalog_price_history`)).rejects.toThrow(/append-only/);
  });

  it("toutes les nouvelles tables ont RLS FORCE", async () => {
    const { rows } = await admin.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1)`,
      [["activities", "product_packagings", "product_batches", "product_service_details", "service_staff", "recipe_components", "branch_product_settings", "catalog_price_history"]],
    );
    expect(rows).toHaveLength(8);
    for (const r of rows) expect(r).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  });
});
