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
import { createSale, cancelSale, listSales, salesTodayStats } from "../../src/server/sales";
import {
  settleReceivable, listReceivablePayments, listOpenReceivables, recordReceivableReminder,
  setReceivableDueDate, setCreditTerm, getCreditTerm,
} from "../../src/server/receivables";
import { addDaysIso, creditStatus } from "../../src/lib/receivables";
import { listNotifications } from "../../src/server/notifications";
import { reportsOverview } from "../../src/server/reports";
import { updateOrganizationTimezone } from "../../src/server/organization-settings";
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

const { APP_URL, AUTH_URL } = urlsFor("pos-reports");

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
    `SELECT coalesce(sum(total_minor - discount_minor), 0)::bigint AS rev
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
  process.env.AUTH_DATABASE_URL = AUTH_URL;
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

    // Vente simple en espèces : aucun client n'est obligatoire ni créé.
    const anonymousSale = await createSale(alice.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      items: [{ productId: pId, name: "Colis de riz", qty: 1, unitPriceMinor: 1500 }],
    });
    expect(anonymousSale.duplicate).toBe(false);
    expect(anonymousSale.customerId).toBeNull();

    // Le crédit doit rester rattaché à un client pour suivre la créance.
    await expect(createSale(alice.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "credit",
      items: [{ productId: pId, name: "Colis de riz", qty: 1, unitPriceMinor: 1500 }],
    })).rejects.toMatchObject({ status: 400 });

    // Le ticket (facture) est attaché à cette vente ; le stock a décru.
    expect(await stockAt(brA, pId)).toBe(36); // 40 − (3 + 1)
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

    // Le propriétaire peut autoriser un prix négocié (journalisé côté serveur).
    const negotiatedSale = await createSale(alice.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Prix négocié autorisé",
      items: [{ productId: pId, name: "T-shirt", qty: 1, unitPriceMinor: 1900 }],
    });
    expect(negotiatedSale.totalMinor).toBe(1900);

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
      `SELECT credit_usd_minor::bigint AS c FROM customers WHERE name = 'Client crédit'`,
    );
    expect(Number(rows[0].c)).toBe(1500); // 2000 − 500

    const payment = { amountMinor: 700, paymentMethod: "transfer" as const, idempotencyKey: uuidv7() };
    const first = await settleReceivable(alice.headers, creditSale.saleId, payment);
    const retry = await settleReceivable(alice.headers, creditSale.saleId, payment);
    expect(first.duplicate).toBe(false);
    expect(retry).toMatchObject({ paymentId: first.paymentId, duplicate: true });
    await expect(settleReceivable(alice.headers, creditSale.saleId, {
      amountMinor: 801, paymentMethod: "transfer", idempotencyKey: uuidv7(),
    })).rejects.toMatchObject({ status: 409, code: "OVERPAYMENT" });
    expect((await listReceivablePayments(alice.headers, creditSale.saleId))).toHaveLength(1);
    const balance = await admin.query(`SELECT credit_usd_minor::bigint AS c FROM customers WHERE name = 'Client crédit'`);
    expect(Number(balance.rows[0].c)).toBe(800); // 1500 − 700; never mixed with CDF
    const ledgerContext = await admin.query(`SELECT s.org_id, s.customer_id, s.currency FROM sales s WHERE s.id=$1`, [creditSale.saleId]);
    const ledgerRow = ledgerContext.rows[0];
    await expect(admin.query(`INSERT INTO receivable_payments (id, org_id, customer_id, sale_id, currency, amount_minor, payment_method, idempotency_key, received_by)
      VALUES ($1,$2,$3,$4,$5,801,'transfer',$6,$7)`, [uuidv7(), ledgerRow.org_id, ledgerRow.customer_id, creditSale.saleId, ledgerRow.currency, uuidv7(), alice.user.id]))
      .rejects.toThrow(/receivable overpayment/);
    await expect(admin.query(`UPDATE receivable_payments SET amount_minor=1 WHERE id=$1`, [first.paymentId]))
      .rejects.toThrow(/append-only/);

    // 0028 — RELANCES : échéance par défaut, relances journalisées, promesse, report.
    let open = (await listOpenReceivables(alice.headers, brA)).find((r) => r.saleId === creditSale.saleId)!;
    expect(open.dueMinor).toBe(800);
    expect(open.dueOnExplicit).toBe(false);
    expect(open.dueOn).toBe(addDaysIso(open.saleDate, 30));
    expect(open.reminderCount).toBe(0);
    await recordReceivableReminder(alice.headers, creditSale.saleId, { channel: "whatsapp" });
    const promise = addDaysIso(open.today, 3);
    await recordReceivableReminder(alice.headers, creditSale.saleId, { channel: "call", note: "Paiera vendredi", promisedOn: promise });
    await expect(recordReceivableReminder(alice.headers, creditSale.saleId, { channel: "pigeon" })).rejects.toThrow();
    await setReceivableDueDate(alice.headers, creditSale.saleId, { dueOn: addDaysIso(open.today, -5) });
    open = (await listOpenReceivables(alice.headers, brA)).find((r) => r.saleId === creditSale.saleId)!;
    expect(open).toMatchObject({ reminderCount: 2, lastReminderChannel: "call", promisedOn: promise, dueOnExplicit: true });
    expect(open.dueOn).toBe(addDaysIso(open.today, -5));
    expect(creditStatus(open.dueOn, open.today, open.promisedOn).status).toBe("promised");
    expect(creditStatus(open.dueOn, open.today, null)).toEqual({ status: "late", days: 5 });
    await setCreditTerm(alice.headers, { days: 10 });
    expect(await getCreditTerm(alice.headers)).toEqual({ days: 10 });
    await expect(admin.query(`UPDATE receivable_reminders SET channel='sms' WHERE sale_id=$1`, [creditSale.saleId]))
      .rejects.toThrow(/append-only/);
    // Daily bell alert: one overdue credit (the promised one is excluded).
    const lateSale = await createSale(alice.headers, {
      branchId: brA, currency: "USD", paymentMethod: "credit", customerName: "Client retard",
      items: [{ productId: pId, name: "T-shirt", qty: 1, unitPriceMinor: 2000 }],
    });
    await setReceivableDueDate(alice.headers, lateSale.saleId, { dueOn: addDaysIso(open.today, -2) });
    const bell = await listNotifications(alice.headers, new URLSearchParams());
    const alert = bell.items.find((n: { type: string }) => n.type === "credit.overdue") as { title: string; body: string } | undefined;
    expect(alert?.title).toBe("1 crédit(s) client en retard");
    expect(alert?.body).toContain("20 USD");
    // A cash sale is not a credit: no follow-up possible.
    await expect(recordReceivableReminder(alice.headers, negotiatedSale.saleId, { channel: "call" }))
      .rejects.toMatchObject({ status: 404 });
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

    const sellerSales = await listSales(dave.headers, new URLSearchParams());
    expect(sellerSales.every((row) => row.branchId === brA)).toBe(true);
    await expect(listSales(dave.headers, new URLSearchParams({ branchId: brA2 })))
      .rejects.toMatchObject({ status: 403 });

    // Les exceptions monétaires ne sont pas accordées au vendeur par défaut.
    await expect(createSale(dave.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Remise non autorisée",
      discountMinor: 1,
      items: [{ productId: pId, name: "Article isolé", qty: 1, unitPriceMinor: 300 }],
    })).rejects.toMatchObject({ status: 403 });
    await expect(createSale(dave.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "cash",
      customerName: "Prix négocié non autorisé",
      items: [{ productId: pId, name: "Article isolé", qty: 1, unitPriceMinor: 299 }],
    })).rejects.toMatchObject({ status: 403 });
    await expect(createSale(dave.headers, {
      branchId: brA,
      currency: "USD",
      paymentMethod: "credit",
      customerName: "Crédit non autorisé",
      items: [{ productId: pId, name: "Article isolé", qty: 1, unitPriceMinor: 300 }],
    })).rejects.toMatchObject({ status: 403 });
    expect(await stockAt(brA, pId)).toBe(49); // échecs sans mouvement de stock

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

describe("Fuseau horaire par organisation", () => {
  it("valide et persiste les zones IANA via le réglage protégé", async () => {
    await expect(updateOrganizationTimezone(alice.headers, { timezone: "not/a-zone" })).rejects.toThrow();
    await updateOrganizationTimezone(alice.headers, { timezone: "Africa/Lubumbashi" });
    const changed = await admin.query(`SELECT timezone FROM organizations WHERE slug='magasin-pro-pos'`);
    expect(changed.rows[0].timezone).toBe("Africa/Lubumbashi");
    await updateOrganizationTimezone(alice.headers, { timezone: "Africa/Kinshasa" });
  });
});

describe("Scénario 7 — les statistiques /api/reports correspondent aux transactions", () => {
  it("CA, nombre de ventes et panier moyen == réalité en base (ventes completed)", async () => {
    const created = await createProduct(alice.headers, {
      name: "Produit stats",
      prices: { USD: 1000 },
      costUsdMinor: 400,
    });
    const pId = created.id;
    await recordMovement(alice.headers, {
      type: "purchase",
      branchId: brStats,
      productId: pId,
      qty: 1000,
    });

    // Deux ventes completed brutes 1000 et 2000, moins 100 de remise → CA net 2900.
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
      discountMinor: 100,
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

    // Modifier le coût catalogue après vente ne réécrit pas les snapshots historiques.
    await updateProduct(alice.headers, pId, { costUsdMinor: 800 });

    // Le BI rapporte exactement la réalité des ventes completed et son coût historique.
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
    expect(report.revenue.total).toBe(2900);
    expect(report.salesCount).toBeGreaterThanOrEqual(2);
    expect(report.revenue.USD).toBe(2900); // ventes nettes de remises
    expect(report.grossProfit.USD).toBe(1700); // coûts snapshots : 3 × 400, malgré le coût catalogue modifié à 800
    const todayStats = await salesTodayStats(alice.headers, new URLSearchParams({ branchId: brStats }));
    expect(todayStats).toEqual({ count: 2, totalByCurrency: { USD: 2900, CDF: 0 } });

    // Le filtre annuel comprend les transactions de l’année en cours.
    const yearReport = await reportsOverview(
      alice.headers,
      new URLSearchParams({ period: "year", branchId: brStats }),
    );
    expect(yearReport.revenue.USD).toBe(expectedRevenue);
    expect(yearReport.caByPeriod.year.USD).toBe(expectedRevenue);

    const unknownCostProduct = await createProduct(alice.headers, { name: "Produit sans coût historique", prices: { USD: 500 } });
    await recordMovement(alice.headers, { type: "purchase", branchId: brStats, productId: unknownCostProduct.id, qty: 1 });
    await createSale(alice.headers, { branchId: brStats, currency: "USD", paymentMethod: "cash", customerName: "Aucun coût", items: [{ productId: unknownCostProduct.id, name: "Produit sans coût historique", qty: 1, unitPriceMinor: 500 }] });
    const incompleteProfitReport = await reportsOverview(alice.headers, new URLSearchParams({ period: "all", branchId: brStats }));
    expect(incompleteProfitReport.grossProfit.USD).toBeNull(); // bénéfice historique incomplet = non déclaré comme exact
  });
});
