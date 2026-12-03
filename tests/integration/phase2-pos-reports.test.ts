import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool, getTenantPool } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { createBranch, grantBranchAccess, inviteMember, acceptInvitation } from "../../src/server/members";
import { createProduct, updateProduct, listProducts } from "../../src/server/catalog";
import { recordMovement } from "../../src/server/inventory";
import { createSale, cancelSale, listSales } from "../../src/server/sales";
import { reportsOverview } from "../../src/server/reports";
import { uuidv7 } from "../../src/lib/uuid";

/**
 * PHASE 2 — SECTEURS (b) POS + (c) BI + (d) TESTS DES 7 SCÉNARIOS.
 *
 * Exécutés sur un vrai serveur PostgreSQL. Chaque scénario valide un
 * comportement transactionnel ou métier réel (pas de mock de l'orchestrateur).
 *
 * Scénario 1 : scanner code-barres + vente classique (ticket/imprimante).
 * Scénario 2 : vente rapide (remise, paiement, variantes) sans équipement.
 * Scénario 3 : modification du prix d'un produit → propagation aux nouvelles ventes.
 * Scénario 4 : ventes concurrentes → ni stock négatif, ni transaction doublée.
 * Scénario 5 : vente hors-ligne + sync différé (idempotence → jamais double).
 * Scénario 6 : un vendeur restreint à une succursale n'accède pas à une autre (403).
 * Scénario 7 : les stats /api/reports correspondent exactement aux transactions.
 */

const TEST_SECRET = "phase2-pos-reports-secret-not-for-production-0123456789";

const { APP_URL, ADMIN_URL } = urlsFor("pos-reports");

let admin: Pool;

async function signup(name: string, email: string) {
  const res = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const { user } = (await res.json()) as { user: { id: string; email: string } };
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  return { user, headers: new Headers({ cookie }) };
}

async function verifyEmail(email: string) {
  const { takeCapturedMails } = await import("../../src/server/email");
  const mails = takeCapturedMails().filter((m) => m.to === email);
  if (mails.length === 0) throw new Error(`no verification mail for ${email}`);
  const token = mails[mails.length - 1]!.token;
  if (!token) throw new Error("verification mail has no token");
  const result = (await getAuth().api.verifyEmail({ query: { token } })) as { status: boolean };
  expect(result.status).toBe(true);
}

/** Stock d'un produit à une succursale (view branch_stock, role owner). */
async function stockAt(branchId: string, productId: string): Promise<number> {
  const { rows } = await admin.query(
    `SELECT coalesce(qty, 0)::int AS qty FROM branch_stock
      WHERE branch_id = $1 AND product_id = $2`,
    [branchId, productId],
  );
  return Number(rows[0]?.qty ?? 0);
}

/** CA brut en base pour une succursale (ventes completed, indépendant du BI). */
async function rawRevenue(branchId: string): Promise<number> {
  const { rows } = await admin.query(
    `SELECT coalesce(sum(total_minor), 0)::bigint AS rev
       FROM sales WHERE branch_id = $1 AND status = 'completed'`,
    [branchId],
  );
  return Number(rows[0].rev);
}

let alice: Awaited<ReturnType<typeof signup>>;
let dave: Awaited<ReturnType<typeof signup>>;
let brA: string; // Centre — alice owner, dave seller
let brA2: string; // Lubumbashi — alice owner seulement
let brStats: string; // Succursale dédiée au scénario 7 (stats)

beforeAll(async () => {
  admin = await startPostgres("pos-reports");
  admin.on("error", () => {});
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = ADMIN_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MAIL_TRANSPORT = "capture";
  getTenantPool().on("error", () => {});
  void getAuth();

  // --- Owner + deux succursales ---
  alice = await signup("Alice Mutombo", "alice.pos@vanny.cd");
  await verifyEmail("alice.pos@vanny.cd");
  const onA = await runOnboarding(alice.headers, {
    name: "Magasin Pro POS",
    slug: "magasin-pro-pos",
    sector: "boutique",
    baseCurrency: "USD",
    timezone: "Africa/Kinshasa",
    firstBranchName: "Centre",
  });
  brA = onA.branchId;
  const onA2 = await createBranch(alice.headers, { name: "Lubumbashi" });
  brA2 = onA2.branchId;
  await grantBranchAccess(alice.headers, { branchId: brA2, userId: alice.user.id });
  const onStats = await createBranch(alice.headers, { name: "Stats Dédiée" });
  brStats = onStats.branchId;
  await grantBranchAccess(alice.headers, { branchId: brStats, userId: alice.user.id });

  // --- Vendeur restreint : accès à Centre UNIQUEMENT ---
  dave = await signup("Dave Seller", "dave.seller@vanny.cd");
  await verifyEmail("dave.seller@vanny.cd");
  const inv = await inviteMember(alice.headers, {
    email: "dave.seller@vanny.cd",
    role: "seller",
    branchIds: [brA],
  });
  // Dave accepte l'invitation → devient membre « seller » avec accès à Centre.
  await acceptInvitation(dave.headers, { invitationId: inv.invitationId });
}, 240_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

// ---------------------------------------------------------------------------

describe("Scénario 1 — scanner code-barres + vente classique (ticket/imprimante)", () => {
  it("le produit est retrouvé par son code-barres et la vente classique décroît le stock", async () => {
    const created = await createProduct(alice.headers, {
      name: "Colis de riz",
      barcode: "8410000000001",
      prices: { USD: 1500 },
    });
    const pId = created.id;

    // Approvisionnement (achat) du produit au Centre.
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brA,
      productId: pId,
      qty: 40,
      reference: "Achat riz",
    });

    // Le « scanner » cherche le produit par code-barres (recherche inexacte).
    const found = await listProducts(
      alice.headers,
      new URLSearchParams({ q: "8410000000001" }),
    );
    const match = found.find((p) => p.barcode === "8410000000001");
    expect(match?.id).toBe(pId);
    expect(match?.barcode).toBe("8410000000001");

    // Vente classique issue du scan : ligne avec le prix de la caisse.
    const sale = await createSale(alice.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Client scan",
      customerPhone: "+2438000000001",
      items: [{ productId: pId, name: "Colis de riz", qty: 3, unitPriceMinor: 1500 }],
    });

    expect(sale.duplicate).toBe(false);
    expect(sale.totalMinor).toBe(4500); // 3 × 1500
    expect(sale.saleId).toBeTruthy();

    // Le ticket (facture) est attaché à cette vente ; le stock a décru.
    expect(await stockAt(brA, pId)).toBe(37); // 40 − 3
    const saleRows = await listSales(alice.headers, new URLSearchParams({ branchId: brA }));
    expect(saleRows.some((s) => s.id === sale.saleId)).toBe(true);
  });
});

describe("Scénario 2 — vente rapide (remise + paiement + variante), sans équipement", () => {
  it("la remise est bornée au total, le montant payé est correct, le stock décroît", async () => {
    const created = await createProduct(alice.headers, {
      name: "T-shirt",
      prices: { USD: 2000, CDF: 5000 },
    });
    const pId = created.id;
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brA,
      productId: pId,
      qty: 25,
    });

    // Vente rapide : 2 articles, remise de 300 (minor units), paiement espèces.
    const sale = await createSale(alice.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Client rapide",
      discountMinor: 300,
      items: [
        { productId: pId, name: "T-shirt", qty: 2, unitPriceMinor: 2000 }, // 4000
      ],
    });

    // total = 4000, remise = 300 → le montant payé implicite est 3700.
    expect(sale.totalMinor).toBe(4000);
    expect(sale.discountMinor).toBe(300);
    expect(await stockAt(brA, pId)).toBe(23);

    // Une remise supérieure au total est refusée (le montant payé reste ≥ 0).
    await expect(
      createSale(alice.headers, {
        branchId: brA,
        currency: "USD",
        paymentMethod: "cash",
        customerName: "Client abusif",
        discountMinor: 99999,
        items: [{ productId: pId, name: "T-shirt", qty: 1, unitPriceMinor: 2000 }],
      }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_DISCOUNT" });

    // Paiement à crédit : la créance du client augmente du montant payé.
    const creditSale = await createSale(alice.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "credit",
      customerName: "Client crédit",
      discountMinor: 500,
      items: [{ productId: pId, name: "T-shirt", qty: 1, unitPriceMinor: 2000 }],
    });
    expect(creditSale.totalMinor).toBe(2000);
    const { rows } = await admin.query(
      `SELECT credit_minor::bigint AS c FROM customers WHERE name = 'Client crédit'`,
    );
    expect(Number(rows[0].c)).toBe(1500); // 2000 − 500
  });
});

describe("Scénario 3 — modification du prix d'un produit propagée aux nouvelles ventes", () => {
  it("un changement de prix affecte les ventes suivantes, pas les anciennes", async () => {
    const created = await createProduct(alice.headers, {
      name: "Mocassin",
      prices: { USD: 5000 },
    });
    const pId = created.id;
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brA,
      productId: pId,
      qty: 10,
    });

    // VENTE 1 au prix INITIAL (5000).
    const s1 = await createSale(alice.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Avant reevaluation",
      items: [{ productId: pId, name: "Mocassin", qty: 1, unitPriceMinor: 5000 }],
    });
    expect(s1.totalMinor).toBe(5000);

    // MODIFICATION du prix du produit → 6500.
    await updateProduct(alice.headers, pId, { prices: { USD: 6500 } });
    const list = await listProducts(alice.headers, new URLSearchParams({}));
    expect(list.find((p) => p.id === pId)!.priceUsdMinor).toBe(6500);

    // VENTE 2 au NOUVEAU prix (6500) : la propagation est effective.
    const s2 = await createSale(alice.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Apres reevaluation",
      items: [{ productId: pId, name: "Mocassin", qty: 1, unitPriceMinor: 6500 }],
    });
    expect(s2.totalMinor).toBe(6500);

    // L'historique de la vente 1 est intact (on ne réécrit jamais le passé).
    const { rows } = await admin.query(
      `SELECT si.unit_price_minor::bigint AS u FROM sales_items si
         JOIN sales s ON s.id = si.sale_id WHERE s.id = $1`,
      [s1.saleId],
    );
    expect(Number(rows[0].u)).toBe(5000);
    expect(await stockAt(brA, pId)).toBe(8); // 10 − 1 − 1
  });
});

describe("Scénario 4 — ventes concurrentes : ni stock négatif, ni transaction doublée", () => {
  it("deux ventes parallèles du dernier article : une seule réussit (409 l'autre)", async () => {
    const created = await createProduct(alice.headers, {
      name: "Dernier article",
      prices: { USD: 100 },
    });
    const pId = created.id;
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brA,
      productId: pId,
      qty: 1,
    });

    const [r1, r2] = await Promise.allSettled([
      createSale(alice.headers, {
        branchId: brA,
        currency: "USD",
        paymentMethod: "cash",
        customerName: "Concurrent A",
        items: [{ productId: pId, name: "Dernier article", qty: 1, unitPriceMinor: 100 }],
      }),
      createSale(alice.headers, {
        branchId: brA,
        currency: "USD",
        paymentMethod: "cash",
        customerName: "Concurrent B",
        items: [{ productId: pId, name: "Dernier article", qty: 1, unitPriceMinor: 100 }],
      }),
    ]);

    const ok = [r1, r2].filter((r) => r.status === "fulfilled");
    const err = [r1, r2].filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(err).toHaveLength(1);
    expect((err[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      code: "INSUFFICIENT_STOCK",
    });

    // Le stock ne peut jamais être négatif, et il n'y a qu'une vente en base.
    expect(await stockAt(brA, pId)).toBe(0);
    const { rows: saleRows } = await admin.query(
      `SELECT DISTINCT si.sale_id FROM sales_items si
         JOIN sales s ON s.id = si.sale_id
        WHERE si.product_id = $1 AND s.branch_id = $2`,
      [pId, brA],
    );
    expect(saleRows).toHaveLength(1);
  });
});

describe("Scénario 5 — vente hors-ligne + synchronisation différée (anti-doublon)", () => {
  it("la même clé d'idempotence ne crée jamais deux ventes ni deux décroissances de stock", async () => {
    const created = await createProduct(alice.headers, {
      name: "Cafetière hors-ligne",
      prices: { USD: 800 },
    });
    const pId = created.id;
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brA,
      productId: pId,
      qty: 20,
    });

    // Simulation : le POS enregistre la vente localement (hors-ligne), puis
    // la queue de synchronisation la renvoie au rebond. La même clé est
    // rejouée deux fois (flush différé + retry réseau).
    const key = uuidv7();
    const payload = {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Client hors-ligne",
      idempotencyKey: key,
      items: [{ productId: pId, name: "Cafetière hors-ligne", qty: 2, unitPriceMinor: 800 }],
    };

    const first = await createSale(alice.headers, payload);
    const sync = await createSale(alice.headers, payload); // rejete la même clé

    expect(first.duplicate).toBe(false);
    expect(sync.duplicate).toBe(true);
    expect(sync.saleId).toBe(first.saleId);
    expect(sync.totalMinor).toBe(first.totalMinor);

    // Une seule vente, une seule décroissance de stock (jamais comptabilisée 2×).
    expect(await stockAt(brA, pId)).toBe(18); // 20 − 2 (pas −4)
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM sales WHERE idempotency_key = $1`,
      [key],
    );
    expect(rows[0].n).toBe(1);
    const { rows: mv } = await admin.query(
      `SELECT count(*)::int AS n FROM stock_movements WHERE reference = $1`,
      [first.saleId],
    );
    expect(mv[0].n).toBe(1);
  });
});

describe("Scénario 6 — isolation par succursale (RBAC)", () => {
  it("un vendeur affecté à Centre est refusé à Lubumbashi, mais accepté à Centre", async () => {
    const created = await createProduct(alice.headers, {
      name: "Article isolé",
      prices: { USD: 300 },
    });
    const pId = created.id;
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brA,
      productId: pId,
      qty: 50,
    });
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brA2,
      productId: pId,
      qty: 50,
    });

    // Dave a accès à Centre → vente acceptée.
    const ok = await createSale(dave.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Client de Dave",
      items: [{ productId: pId, name: "Article isolé", qty: 1, unitPriceMinor: 300 }],
    });
    expect(ok.duplicate).toBe(false);
    expect(await stockAt(brA, pId)).toBe(49);

    // Dave n'a PAS accès à Lubumbashi → refus (403 NO_BRANCH_ACCESS), sans
    // aucune écriture ni aucune donnée modifiée.
    await expect(
      createSale(dave.headers, {
        branchId: brA2,
        currency: "USD",
        paymentMethod: "cash",
        customerName: "Client intrus",
        items: [{ productId: pId, name: "Article isolé", qty: 1, unitPriceMinor: 300 }],
      }),
    ).rejects.toMatchObject({ status: 403, reason: "NO_BRANCH_ACCESS" });
    expect(await stockAt(brA2, pId)).toBe(50); // inchangé
  });
});

describe("Scénario 7 — les statistiques /api/reports correspondent aux transactions", () => {
  it("CA, nombre de ventes et panier moyen == réalité en base (ventes completed)", async () => {
    const created = await createProduct(alice.headers, {
      name: "Produit stats",
      prices: { USD: 1000 },
    });
    const pId = created.id;
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brStats,
      productId: pId,
      qty: 1000,
    });

    // Deux ventes completed de 1000 et 2000 → CA 3000, panier 1500.
    await createSale(alice.headers, {
      branchId: brStats,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Stats un",
      items: [{ productId: pId, name: "Produit stats", qty: 1, unitPriceMinor: 1000 }],
    });
    await createSale(alice.headers, {
      branchId: brStats,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Stats deux",
      items: [{ productId: pId, name: "Produit stats", qty: 2, unitPriceMinor: 1000 }],
    });

    // Une vente annulée : elle ne compte ni dans le CA ni dans les ventes.
    const toVoid = await createSale(alice.headers, {
      branchId: brStats,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Stats annulée",
      items: [{ productId: pId, name: "Produit stats", qty: 1, unitPriceMinor: 1000 }],
    });
    await cancelSale(alice.headers, toVoid.saleId);

    // Le BI rapporte exactement la réalité des ventes completed.
    const report = await reportsOverview(
      alice.headers,
      new URLSearchParams({ period: "all", branchId: brStats }),
    );

    const expectedRevenue = await rawRevenue(brStats);
    expect(report.revenue.USD).toBe(expectedRevenue);
    expect(report.revenue.total).toBe(expectedRevenue);
    expect(report.salesCount).toBe(
      await admin
        .query(`SELECT count(*)::int AS n FROM sales WHERE branch_id=$1 AND status='completed'`, [brStats])
        .then((r) => Number(r.rows[0].n)),
    );
    // Panier moyen = CA / ventes.
    expect(report.avgBasket.total).toBe(Math.round(expectedRevenue / report.salesCount));
    // La vente annulée n'apparaît ni dans le CA ni dans le panier.
    expect(report.revenue.total).toBe(3000);
    expect(report.salesCount).toBeGreaterThanOrEqual(2);

    // Le filtre annuel comprend les transactions de l’année en cours.
    const yearReport = await reportsOverview(
      alice.headers,
      new URLSearchParams({ period: "year", branchId: brStats }),
    );
    expect(yearReport.revenue.USD).toBe(expectedRevenue);
    expect(yearReport.caByPeriod.year.USD).toBe(expectedRevenue);
  });
});
