import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool, getTenantPool, withTenantDb } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import {
  acceptInvitation,
  createBranch,
  deleteBranch,
  grantBranchAccess,
  inviteMember,
  listBranches,
  updateBranch,
} from "../../src/server/members";
import { createProduct } from "../../src/server/catalog";
import {
  cancelTransfer,
  listMovements,
  listStock,
  listTransfers,
  receiveTransfer,
  recordMovement,
  shipTransfer,
  transferStock,
} from "../../src/server/inventory";
import { cancelSale, createSale, listSales } from "../../src/server/sales";
import { reportsOverview } from "../../src/server/reports";
import { exportReportWorkbook } from "../../src/server/data-export";
import { inflateRawSync } from "node:zlib";
import {
  assignmentHistory,
  commandCenter,
  setAssignmentStatus,
  staffDirectory,
  upsertAssignment,
} from "../../src/server/branch-staff";
import { revokeBranchAccess, setMemberStatus } from "../../src/server/team";
import { listExpenses, createExpense } from "../../src/server/sections";
import { authorize } from "../../src/server/rbac/authorize";
import type { Permission } from "../../src/server/rbac/permissions";

/**
 * 0024 — MULTI-SUCCURSALES · ACTIVITÉS · PERSONNEL MULTI-AFFECTATIONS.
 *
 * Real PostgreSQL, real RLS, runtime role WITHOUT the 13 platform tables
 * (same grants as production). The 14 acceptance scenarios of the spec +
 * security extras (tampering, suspension, other org) + the Rapports
 * PG-42501 regression (no SELECT on the branch_stock view).
 */

const { APP_URL, AUTH_URL } = urlsFor("branches");
let admin: Pool;

type Session = { user: { id: string; email: string }; headers: Headers };

async function signup(name: string, email: string): Promise<Session> {
  const res = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const { user } = (await res.json()) as { user: { id: string; email: string } };
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  const { takeCapturedMails } = await import("../../src/server/email");
  const token = takeCapturedMails().filter((m) => m.to === email).pop()?.token;
  if (!token) throw new Error(`no verification mail for ${email}`);
  await getAuth().api.verifyEmail({ query: { token } });
  return { user, headers: new Headers({ cookie }) };
}

async function stockAt(branchId: string, productId: string): Promise<number> {
  const { rows } = await admin.query(
    `SELECT coalesce(sum(qty_delta),0)::int AS q FROM stock_movements WHERE branch_id = $1 AND product_id = $2`,
    [branchId, productId],
  );
  return Number(rows[0]?.q ?? 0);
}

async function can(orgId: string, userId: string, permission: Permission, branchId?: string): Promise<string> {
  try {
    await withTenantDb(orgId, (db) => authorize(db, branchId ? { userId, permission, branchId } : { userId, permission }));
    return "OK";
  } catch (e) {
    return (e as { reason?: string }).reason ?? String(e);
  }
}

let owner: Session; // Olivia — Owner of « Groupe Vanny »
let patrick: Session; // ONE account, 3 branches, 3 roles
let sam: Session; // legacy invitation (branchIds, no per-branch role)
let bob: Session; // Owner of ANOTHER company
let orgA: string;
let siege: string;
let brB: string;
const br: Record<"boutique" | "bar" | "pharma" | "alim", string> = { boutique: "", bar: "", pharma: "", alim: "" };
let productId: string;

beforeAll(async () => {
  admin = await startPostgres("branches");
  admin.on("error", () => {});
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = "multi-branch-staff-secret-not-for-production-0123456789";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MAIL_TRANSPORT = "capture";
  getTenantPool().on("error", () => {});
  void getAuth();

  owner = await signup("Olivia Owner", "olivia@groupe.cd");
  const on = await runOnboarding(owner.headers, {
    name: "Groupe Vanny",
    slug: "groupe-vanny",
    sector: "boutique",
    baseCurrency: "USD",
    timezone: "Africa/Lubumbashi",
    firstBranchName: "Siège",
  });
  orgA = on.orgId;
  siege = on.branchId;

  patrick = await signup("Patrick Kabila", "patrick@groupe.cd");
  const invP = await inviteMember(owner.headers, { email: "patrick@groupe.cd", role: "seller" });
  await acceptInvitation(patrick.headers, { invitationId: invP.invitationId });

  bob = await signup("Bob Autre", "bob@autre.cd");
  const onB = await runOnboarding(bob.headers, {
    name: "Autre Société",
    slug: "autre-societe",
    sector: "boutique",
    baseCurrency: "USD",
    timezone: "Africa/Kinshasa",
    firstBranchName: "Autre Centre",
  });
  brB = onB.branchId;
}, 240_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

describe("Scénario 1 — l'Owner crée 4 succursales d'activités différentes", () => {
  it("crée branches + activités + catégories, sans nouvelle entreprise", async () => {
    const orgsBefore = Number((await admin.query(`SELECT count(*)::int n FROM organizations`)).rows[0].n);
    const a = await createBranch(owner.headers, { name: "Boutique Likasi", code: "btq", newActivity: { sector: "clothing" }, address: "Av. Lumumba" });
    const b = await createBranch(owner.headers, { name: "Bar Le Palmier", code: "BAR", newActivity: { sector: "bar_restaurant" }, allowedCurrencies: ["CDF"] });
    const c = await createBranch(owner.headers, { name: "Pharmacie Santé", code: "PHA", newActivity: { sector: "pharmacy" } });
    const d = await createBranch(owner.headers, { name: "Alimentation Kolwezi", code: "ALI", newActivity: { sector: "grocery" } });
    br.boutique = a.branchId;
    br.bar = b.branchId;
    br.pharma = c.branchId;
    br.alim = d.branchId;
    for (const x of [a, b, c, d]) {
      expect(x.activityId).toBeTruthy();
      expect(x.createdActivity!.createdCategories).toBeGreaterThan(0);
    }
    const { rows } = await admin.query(
      `SELECT b.code, b.allowed_currencies, a.sector, (SELECT count(*)::int FROM categories c WHERE c.activity_id = a.id) AS cats
         FROM branches b JOIN branch_activities ba ON ba.branch_id = b.id JOIN activities a ON a.id = ba.activity_id
        WHERE b.org_id = $1 ORDER BY b.code`,
      [orgA],
    );
    expect(rows.map((r) => [r.code, r.sector])).toEqual([
      ["ALI", "grocery"],
      ["BAR", "bar_restaurant"],
      ["BTQ", "clothing"],
      ["PHA", "pharmacy"],
    ]);
    expect(rows.find((r) => r.code === "BAR").allowed_currencies).toEqual(["CDF"]);
    // A new branch never creates a new company nor a new owner.
    expect(Number((await admin.query(`SELECT count(*)::int n FROM organizations`)).rows[0].n)).toBe(orgsBefore);
    // Code unique per company, case-insensitive.
    await expect(createBranch(owner.headers, { name: "Bar 2", code: "bar" })).rejects.toMatchObject({ status: 409, code: "BRANCH_CODE_EXISTS" });
    await expect(createBranch(owner.headers, { name: "X", allowedCurrencies: [] })).rejects.toThrow();
    // Another company may reuse the same code (isolation).
    const other = await createBranch(bob.headers, { name: "Bar Bob", code: "BAR" });
    expect(other.branchId).toBeTruthy();
  });
});

describe("Scénario 2 — chaque succursale a son propre stock", () => {
  it("même article au catalogue, quantités séparées", async () => {
    const p = await createProduct(owner.headers, { name: "Eau 50cl", prices: { USD: 100, CDF: 2500 } });
    productId = p.id;
    await recordMovement(owner.headers, { type: "purchase", branchId: br.boutique, productId, qty: 10 });
    await recordMovement(owner.headers, { type: "purchase", branchId: br.bar, productId, qty: 5 });
    await recordMovement(owner.headers, { type: "purchase", branchId: br.pharma, productId, qty: 4 });
    const stock = await listStock(owner.headers, new URLSearchParams());
    const qty = (b: string) => stock.find((s) => s.branchId === b && s.productId === productId)?.qty;
    expect(qty(br.boutique)).toBe(10);
    expect(qty(br.bar)).toBe(5);
    expect(qty(br.pharma)).toBe(4);
    expect(qty(br.alim)).toBeUndefined();
  });
});

describe("Scénarios 3-5 — un employé, un compte, 3 succursales, 3 rôles", () => {
  it("Patrick : Gérant au bar, Caissier à la pharmacie, Vendeur à la boutique", async () => {
    await upsertAssignment(owner.headers, { userId: patrick.user.id, branchId: br.bar, role: "manager", jobTitle: "Gérant du bar" });
    await upsertAssignment(owner.headers, { userId: patrick.user.id, branchId: br.pharma, role: "cashier" });
    await upsertAssignment(owner.headers, { userId: patrick.user.id, branchId: br.boutique, role: "seller" });
    const users = await admin.query(`SELECT count(*)::int n FROM "user" WHERE email = 'patrick@groupe.cd'`);
    expect(users.rows[0].n).toBe(1);
    const mem = await admin.query(`SELECT count(*)::int n FROM member WHERE user_id = $1`, [patrick.user.id]);
    expect(mem.rows[0].n).toBe(1);
    const dir = await staffDirectory(owner.headers);
    const p = dir.people.find((x) => x.userId === patrick.user.id)!;
    expect(p.name).toBe("Patrick Kabila");
    const roleAt = (b: string) => p.assignments.find((a) => a.branchId === b)?.role;
    expect(roleAt(br.bar)).toBe("manager");
    expect(roleAt(br.pharma)).toBe("cashier");
    expect(roleAt(br.boutique)).toBe("seller");
    expect(p.assignments).toHaveLength(3);
    // The employee only sees HIS branches, with his role in each.
    const mine = await listBranches(patrick.headers);
    expect(mine.map((b) => b.id).sort()).toEqual([br.bar, br.pharma, br.boutique].sort());
    expect(mine.find((b) => b.id === br.bar)!.myRoleLabel).toBe("Gérant");
    expect(mine.find((b) => b.id === br.pharma)!.myRoleLabel).toBe("Caissier");
    // An Owner / Admin cannot be "assigned" (already everywhere).
    await expect(upsertAssignment(owner.headers, { userId: owner.user.id, branchId: br.bar, role: "seller" })).rejects.toMatchObject({ status: 400 });
  });
});

describe("Scénario 6 — les permissions changent avec la succursale active", () => {
  it("même personne, droits différents selon l'affectation", async () => {
    const u = patrick.user.id;
    expect(await can(orgA, u, "inventory.adjust", br.bar)).toBe("OK"); // Gérant
    expect(await can(orgA, u, "inventory.adjust", br.boutique)).toBe("FORBIDDEN"); // Vendeur
    expect(await can(orgA, u, "cash.open", br.pharma)).toBe("OK"); // Caissier
    expect(await can(orgA, u, "cash.open", br.boutique)).toBe("FORBIDDEN"); // Vendeur
    expect(await can(orgA, u, "reports.view", br.bar)).toBe("OK");
    expect(await can(orgA, u, "reports.view", br.pharma)).toBe("FORBIDDEN");
    expect(await can(orgA, u, "sales.create", br.alim)).toBe("NO_BRANCH_ACCESS"); // not assigned
    expect(await can(orgA, u, "sales.create", siege)).toBe("NO_BRANCH_ACCESS");
    // Service level: the stock adjustment works at the bar, not at the boutique.
    await recordMovement(patrick.headers, { type: "adjustment", branchId: br.bar, productId, qty: 1, direction: "in", reason: "Recomptage" });
    await expect(
      recordMovement(patrick.headers, { type: "adjustment", branchId: br.boutique, productId, qty: 1, direction: "in", reason: "test refusé" }),
    ).rejects.toMatchObject({ status: 403 });
    // Reports: Patrick sees ONLY the bar (his manager branch), never the company.
    const rep = await reportsOverview(patrick.headers, new URLSearchParams("period=month"));
    expect(rep.branches.every((b: { branchId: string }) => b.branchId === br.bar)).toBe(true);
    await expect(reportsOverview(patrick.headers, new URLSearchParams(`branchId=${br.pharma}`))).rejects.toMatchObject({ status: 403 });
    const cc = await commandCenter(patrick.headers);
    expect(cc.orgWide).toBe(false);
    expect(cc.branches.map((b) => b.id)).toEqual([br.bar]);
  });
});

describe("Scénario 7 — un Gérant ne peut pas administrer une autre succursale", () => {
  it("ni modifier, ni affecter, ni annuler hors de son bar", async () => {
    await expect(updateBranch(patrick.headers, { id: br.pharma, name: "Piratée" })).rejects.toMatchObject({ status: 403 });
    await expect(updateBranch(patrick.headers, { id: br.bar, name: "Mon bar" })).rejects.toMatchObject({ status: 403 });
    await expect(upsertAssignment(patrick.headers, { userId: patrick.user.id, branchId: br.pharma, role: "manager" })).rejects.toMatchObject({ status: 403 });
    await expect(staffDirectory(patrick.headers)).rejects.toMatchObject({ status: 403 });
    await expect(recordMovement(patrick.headers, { type: "loss", branchId: br.pharma, productId, qty: 1, reason: "test refusé" })).rejects.toMatchObject({ status: 403 });
    // Cancel: allowed for a bar sale (Gérant), refused for a pharmacy sale (Caissier).
    const barSale = await createSale(owner.headers, { branchId: br.bar, currency: "USD", paymentMethod: "cash", items: [{ productId, name: "Eau 50cl", qty: 1, unitPriceMinor: 100 }] });
    const phSale = await createSale(owner.headers, { branchId: br.pharma, currency: "USD", paymentMethod: "cash", items: [{ productId, name: "Eau 50cl", qty: 1, unitPriceMinor: 100 }] });
    await expect(cancelSale(patrick.headers, phSale.saleId, "test")).rejects.toMatchObject({ status: 403 });
    await cancelSale(patrick.headers, barSale.saleId, "erreur de saisie");
  });
});

describe("Scénario 8 — un Vendeur ne modifie pas le stock sans permission", () => {
  it("refus, puis droit à la carte sur CETTE affectation seulement", async () => {
    await expect(recordMovement(patrick.headers, { type: "adjustment", branchId: br.boutique, productId, qty: 1, direction: "out", reason: "test refusé" })).rejects.toMatchObject({ status: 403 });
    await expect(transferStock(patrick.headers, { fromBranchId: br.boutique, toBranchId: br.bar, items: [{ productId, qty: 1 }] })).rejects.toMatchObject({ status: 403 });
    await upsertAssignment(owner.headers, { userId: patrick.user.id, branchId: br.boutique, role: "seller", grants: ["inventory.adjust"] });
    expect(await can(orgA, patrick.user.id, "inventory.adjust", br.boutique)).toBe("OK");
    expect(await can(orgA, patrick.user.id, "inventory.adjust", br.pharma)).toBe("FORBIDDEN"); // never leaks
    // Non-delegable rights are refused at the API.
    await expect(upsertAssignment(owner.headers, { userId: patrick.user.id, branchId: br.boutique, role: "seller", grants: ["branches.manage"] })).rejects.toThrow();
    await upsertAssignment(owner.headers, { userId: patrick.user.id, branchId: br.boutique, role: "seller" });
    expect(await can(orgA, patrick.user.id, "inventory.adjust", br.boutique)).toBe("FORBIDDEN");
  });
});

describe("Scénario 9 — un transfert est tracé (expédition → réception)", () => {
  it("2 étapes, pas de double opération, historique immuable", async () => {
    const boutiqueBefore = await stockAt(br.boutique, productId);
    const barBefore = await stockAt(br.bar, productId);
    const key = "trf-test-key-0001";
    const t = await shipTransfer(owner.headers, { fromBranchId: br.boutique, toBranchId: br.bar, items: [{ productId, qty: 3 }], idempotencyKey: key, note: "Réassort" });
    expect(t.status).toBe("in_transit");
    expect(await stockAt(br.boutique, productId)).toBe(boutiqueBefore - 3);
    expect(await stockAt(br.bar, productId)).toBe(barBefore); // not yet received
    // Double tap → same transfer, stock moved once.
    const again = await shipTransfer(owner.headers, { fromBranchId: br.boutique, toBranchId: br.bar, items: [{ productId, qty: 3 }], idempotencyKey: key });
    expect(again).toMatchObject({ id: t.id, replayed: true });
    expect(await stockAt(br.boutique, productId)).toBe(boutiqueBefore - 3);
    // The pharmacy cashier cannot receive at the bar? He is the bar MANAGER → may receive.
    await expect(receiveTransfer(patrick.headers, { id: t.id })).resolves.toMatchObject({ status: "received" });
    expect(await stockAt(br.bar, productId)).toBe(barBefore + 3);
    await expect(receiveTransfer(owner.headers, { id: t.id })).rejects.toMatchObject({ status: 409 });
    await expect(cancelTransfer(owner.headers, { id: t.id })).rejects.toMatchObject({ status: 409 });
    const mv = await admin.query(`SELECT branch_id, type, qty_delta FROM stock_movements WHERE reference = $1 ORDER BY created_at`, [t.reference]);
    expect(mv.rows.map((r) => [r.branch_id, r.type, r.qty_delta])).toEqual([
      [br.boutique, "transfer_out", -3],
      [br.bar, "transfer_in", 3],
    ]);
    // Cancel while in transit → goods back at the origin.
    const t2 = await shipTransfer(owner.headers, { fromBranchId: br.boutique, toBranchId: br.pharma, items: [{ productId, qty: 2 }] });
    await expect(receiveTransfer(patrick.headers, { id: t2.id })).rejects.toMatchObject({ status: 403 }); // cashier at pharmacy
    await cancelTransfer(owner.headers, { id: t2.id });
    expect(await stockAt(br.boutique, productId)).toBe(boutiqueBefore - 3);
    await expect(shipTransfer(owner.headers, { fromBranchId: br.boutique, toBranchId: br.bar, items: [{ productId, qty: 999 }] })).rejects.toMatchObject({ status: 409 });
    const list = await listTransfers(owner.headers, new URLSearchParams());
    expect(list.find((x) => x.id === t.id)).toMatchObject({ status: "received", fromBranchName: "Boutique Likasi", toBranchName: "Bar Le Palmier" });
    expect(list.find((x) => x.id === t2.id)?.status).toBe("cancelled");
    // Ledger stays append-only.
    await expect(admin.query(`DELETE FROM stock_movements WHERE reference = $1`, [t.reference])).rejects.toThrow(/append-only/);
  });
});

describe("Scénario 10 — une vente décrémente seulement la bonne succursale", () => {
  it("vente au bar : la boutique et la pharmacie ne bougent pas", async () => {
    const before = { bar: await stockAt(br.bar, productId), btq: await stockAt(br.boutique, productId), ph: await stockAt(br.pharma, productId) };
    await createSale(patrick.headers, { branchId: br.bar, currency: "CDF", paymentMethod: "cash", items: [{ productId, name: "Eau 50cl", qty: 2, unitPriceMinor: 2500 }] });
    expect(await stockAt(br.bar, productId)).toBe(before.bar - 2);
    expect(await stockAt(br.boutique, productId)).toBe(before.btq);
    expect(await stockAt(br.pharma, productId)).toBe(before.ph);
  });
});

describe("Scénario 11 — l'Owner voit des rapports consolidés", () => {
  it("toutes les succursales, USD et CDF séparés", async () => {
    const rep = await reportsOverview(owner.headers, new URLSearchParams("period=month"));
    const ids = rep.branches.map((b: { branchId: string }) => b.branchId);
    expect(ids).toContain(br.bar);
    expect(ids).toContain(br.pharma);
    expect(rep.revenue.CDF).toBeGreaterThanOrEqual(5000);
    expect(rep.revenue.USD).toBeGreaterThanOrEqual(100);
    const cc = await commandCenter(owner.headers);
    expect(cc.orgWide).toBe(true);
    expect(cc.branches).toHaveLength(5); // Siège + 4
    const bar = cc.branches.find((b) => b.id === br.bar)!;
    expect(bar.month.CDF).toBe(5000);
    expect(bar.activities[0]?.sector).toBe("bar_restaurant");
    expect(cc.totals.month.CDF).toBe(5000);
  });
});

describe("Scénario 12 — une autre entreprise n'accède à rien", () => {
  it("ni succursales, ni stock, ni personnel, ni transferts ; branch_id falsifié refusé", async () => {
    const bobBranches = await listBranches(bob.headers);
    expect(bobBranches.some((b) => Object.values(br).includes(b.id))).toBe(false);
    await expect(updateBranch(bob.headers, { id: br.bar, name: "Volée" })).rejects.toMatchObject({ status: 404 });
    await expect(deleteBranch(bob.headers, { id: br.bar })).rejects.toMatchObject({ status: 404 });
    await expect(upsertAssignment(bob.headers, { userId: patrick.user.id, branchId: brB, role: "seller" })).rejects.toMatchObject({ status: 400 });
    await expect(upsertAssignment(bob.headers, { userId: bob.user.id, branchId: br.bar, role: "seller" })).rejects.toMatchObject({ status: 400 });
    const stock = await listStock(bob.headers, new URLSearchParams());
    expect(stock.some((s) => s.productId === productId)).toBe(false);
    await expect(listStock(bob.headers, new URLSearchParams(`branchId=${br.bar}`))).resolves.toEqual([]);
    await expect(shipTransfer(bob.headers, { fromBranchId: br.boutique, toBranchId: brB, items: [{ productId, qty: 1 }] })).rejects.toMatchObject({ status: 404 });
    expect((await staffDirectory(bob.headers)).people.some((p) => p.userId === patrick.user.id)).toBe(false);
    expect((await assignmentHistory(bob.headers, new URLSearchParams())).length).toBe(0);
    expect((await commandCenter(bob.headers)).branches.some((b) => b.id === br.bar)).toBe(false);
    // Patrick (org A) targets a branch of org B → refused, nothing written.
    await expect(createSale(patrick.headers, { branchId: brB, currency: "USD", paymentMethod: "cash", items: [{ productId, name: "Eau", qty: 1, unitPriceMinor: 100 }] })).rejects.toMatchObject({ status: 403 });
    // Malformed branch id in a query string → clean 403, never a 500.
    await expect(reportsOverview(patrick.headers, new URLSearchParams("branchId=' or 1=1 --"))).rejects.toMatchObject({ status: 403 });
  });
});

describe("Scénario 13 — un employé suspendu perd l'accès immédiatement", () => {
  it("suspension d'UNE affectation, puis de la personne entière", async () => {
    await setAssignmentStatus(owner.headers, { userId: patrick.user.id, branchId: br.pharma, status: "suspended", reason: "Écart de caisse" });
    await expect(
      createSale(patrick.headers, { branchId: br.pharma, currency: "USD", paymentMethod: "cash", items: [{ productId, name: "Eau", qty: 1, unitPriceMinor: 100 }] }),
    ).rejects.toMatchObject({ status: 403, reason: "BRANCH_ACCESS_SUSPENDED" });
    // Other assignments keep working.
    await createSale(patrick.headers, { branchId: br.bar, currency: "USD", paymentMethod: "cash", items: [{ productId, name: "Eau", qty: 1, unitPriceMinor: 100 }] });
    const mine = await listBranches(patrick.headers);
    expect(mine.find((b) => b.id === br.pharma)?.myStatus).toBe("suspended");
    // Suspended branch disappears from his sales history scope.
    const rows = await listSales(patrick.headers, new URLSearchParams());
    expect(rows.every((r) => r.branchId !== br.pharma)).toBe(true);
    await setAssignmentStatus(owner.headers, { userId: patrick.user.id, branchId: br.pharma, status: "active" });
    expect(await can(orgA, patrick.user.id, "sales.create", br.pharma)).toBe("OK");
    // Person-wide suspension (0023) blocks every branch at once.
    const { rows: m } = await admin.query(`SELECT id FROM member WHERE user_id = $1`, [patrick.user.id]);
    await setMemberStatus(owner.headers, { memberId: m[0].id, status: "suspended", reason: "Congé" });
    expect(await can(orgA, patrick.user.id, "sales.create", br.bar)).toBe("MEMBER_SUSPENDED");
    await setMemberStatus(owner.headers, { memberId: m[0].id, status: "active" });
    expect(await can(orgA, patrick.user.id, "sales.create", br.bar)).toBe("OK");
  });

  it("historique immuable de toutes les affectations", async () => {
    await revokeBranchAccess(owner.headers, { userId: patrick.user.id, branchId: br.boutique });
    expect(await can(orgA, patrick.user.id, "sales.create", br.boutique)).toBe("NO_BRANCH_ACCESS");
    const h = await assignmentHistory(owner.headers, new URLSearchParams({ userId: patrick.user.id }));
    const actions = h.map((x) => x.action);
    for (const a of ["assigned", "updated", "suspended", "reactivated", "revoked"]) expect(actions).toContain(a);
    expect(h[0]).toMatchObject({ action: "revoked", branchName: "Boutique Likasi", actorName: "Olivia Owner", userName: "Patrick Kabila" });
    await expect(admin.query(`UPDATE branch_access_history SET action = 'assigned'`)).rejects.toThrow(/append-only/);
    await expect(admin.query(`DELETE FROM branch_access_history`)).rejects.toThrow(/append-only/);
  });
});

describe("Scénario 14 — invitations et comptes existants continuent de fonctionner", () => {
  it("invitation avec succursales (sans rôle par succursale) = rôle principal hérité", async () => {
    sam = await signup("Sam Vendeur", "sam@groupe.cd");
    const inv = await inviteMember(owner.headers, { email: "sam@groupe.cd", role: "seller", branchIds: [br.boutique] });
    await acceptInvitation(sam.headers, { invitationId: inv.invitationId });
    const { rows } = await admin.query(`SELECT role, status FROM branch_access WHERE user_id = $1`, [sam.user.id]);
    expect(rows).toEqual([{ role: null, status: "active" }]);
    await createSale(sam.headers, { branchId: br.boutique, currency: "USD", paymentMethod: "cash", items: [{ productId, name: "Eau", qty: 1, unitPriceMinor: 100 }] });
    await expect(createSale(sam.headers, { branchId: br.bar, currency: "USD", paymentMethod: "cash", items: [{ productId, name: "Eau", qty: 1, unitPriceMinor: 100 }] })).rejects.toMatchObject({ status: 403 });
    const mine = await listBranches(sam.headers);
    expect(mine.map((b) => b.id)).toEqual([br.boutique]);
    expect(mine[0]!.myRole).toBe("seller");
    // Legacy grant API (body { branchId, userId }) still works and is traced.
    await grantBranchAccess(owner.headers, { branchId: br.alim, userId: sam.user.id });
    expect(await can(orgA, sam.user.id, "sales.create", br.alim)).toBe("OK");
    const h = await assignmentHistory(owner.headers, new URLSearchParams({ userId: sam.user.id }));
    expect(h.some((x) => x.action === "assigned" && x.branchId === br.alim)).toBe(true);
    // Owner still everywhere, without any assignment.
    expect(await can(orgA, owner.user.id, "inventory.adjust", br.pharma)).toBe("OK");
  });
});

describe("Extras — sécurité et non-régression", () => {
  it("Rapports fonctionne même sans droit SELECT sur la vue branch_stock (PG-42501)", async () => {
    await admin.query(`REVOKE ALL ON branch_stock FROM tenant_app`);
    try {
      const rep = await reportsOverview(owner.headers, new URLSearchParams("period=month"));
      expect(rep.stockValue).toBeDefined();
      const scoped = await reportsOverview(owner.headers, new URLSearchParams(`period=month&branchId=${br.bar}`));
      expect(scoped.branches.every((b: { branchId: string }) => b.branchId === br.bar)).toBe(true);
    } finally {
      await admin.query(`GRANT SELECT ON branch_stock TO tenant_app`);
    }
  });

  it("une succursale avec historique ne se supprime pas : on la désactive", async () => {
    await expect(deleteBranch(owner.headers, { id: br.bar })).rejects.toMatchObject({ status: 409, code: "BRANCH_HAS_HISTORY" });
    await updateBranch(owner.headers, { id: br.alim, isActive: false });
    const empty = await createBranch(owner.headers, { name: "Erreur de saisie" });
    await deleteBranch(owner.headers, { id: empty.branchId });
    const sales = await admin.query(`SELECT count(*)::int n FROM sales WHERE branch_id = $1`, [br.bar]);
    expect(sales.rows[0].n).toBeGreaterThan(0);
  });

  it("Dépenses : l'Owner enregistre une dépense société ; un vendeur seulement dans sa succursale", async () => {
    await createExpense(owner.headers, { label: "Loyer siège", amountMinor: 50000, currency: "USD", category: "loyer" });
    await expect(createExpense(sam.headers, { label: "x", amountMinor: 100, currency: "USD", category: "autre" })).rejects.toMatchObject({ status: 403 });
    const list = await listExpenses(owner.headers);
    expect(list.some((e) => e.label === "Loyer siège")).toBe(true);
    // Patrick, Gérant au bar : dépense au bar OK ; à la boutique (Vendeur) refusée ;
    // sans succursale (dépense société) refusée.
    await createExpense(patrick.headers, { branchId: br.bar, label: "Glace du bar", amountMinor: 2000, currency: "CDF", category: "achats" });
    await expect(createExpense(patrick.headers, { branchId: br.boutique, label: "x", amountMinor: 100, currency: "USD" })).rejects.toMatchObject({ status: 403 });
    await expect(createExpense(patrick.headers, { label: "x", amountMinor: 100, currency: "USD" })).rejects.toMatchObject({ status: 403 });
    const mine = await listExpenses(patrick.headers);
    expect(mine.some((e) => e.label === "Glace du bar")).toBe(true);
    expect(mine.every((e) => e.branchId === br.bar)).toBe(true);
  });

  it("mouvements de stock : un employé ne voit que ses succursales", async () => {
    const mv = await listMovements(patrick.headers, new URLSearchParams());
    const allowed = new Set([br.bar, br.pharma]);
    expect(mv.length).toBeGreaterThan(0);
    expect(mv.every((m) => allowed.has(m.branchId))).toBe(true);
    await expect(listMovements(patrick.headers, new URLSearchParams(`branchId=${br.boutique}`))).rejects.toMatchObject({ status: 403 });
  });
});

/** Read every part of an .xlsx (zip) as text — no Excel library needed. */
function xlsxParts(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8);
    const csize = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const start = p + 30 + nameLen + buf.readUInt16LE(p + 28);
    const raw = buf.subarray(start, start + csize);
    out.set(buf.subarray(p + 30, p + 30 + nameLen).toString(), (method === 8 ? inflateRawSync(raw) : raw).toString("utf8"));
    p = start + csize;
  }
  return out;
}
const sheetNames = (parts: Map<string, string>) =>
  [...(parts.get("xl/workbook.xml") ?? "").matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
const allText = (parts: Map<string, string>) => [...parts.values()].join("\n");

describe("B3 — export Excel des données (même périmètre que Rapports)", () => {
  it("l'Owner télécharge tout : ventes, dépenses, stock, produits, clients", async () => {
    const f = await exportReportWorkbook(owner.headers, new URLSearchParams("period=all"));
    expect(f.fileName).toMatch(/^VANNY-groupe-vanny-all-\d{4}-\d{2}-\d{2}\.xlsx$/);
    expect(f.body.subarray(0, 2).toString()).toBe("PK");
    const parts = xlsxParts(f.body);
    expect(sheetNames(parts)).toEqual(["Résumé", "Tickets", "Lignes de vente", "Stock", "Dépenses", "Produits", "Clients"]);
    const txt = allText(parts);
    for (const s of ["Toutes les succursales", "Eau 50cl", "Loyer siège", "Glace du bar", "Pharmacie Santé", "Bar Le Palmier"]) {
      expect(txt, s).toContain(s);
    }
    // Nothing from the other company, and never a formula.
    expect(txt).not.toContain("Autre Centre");
    expect(txt).not.toMatch(/<f[ >]/);
    expect(txt).toContain(">pièce<"); // legacy unit code shown in French
    expect(txt).not.toContain(">piece<");
    // A cancelled ticket: "Annulée", and nothing in the "Payé" columns (J, M).
    const tickets = parts.get("xl/worksheets/sheet2.xml")!;
    const cancelledRow = [...tickets.matchAll(/<row r="(\d+)">(.*?)<\/row>/g)].find((m) => (m[2] ?? "").includes(">Annulée<"));
    expect(cancelledRow).toBeDefined();
    expect(cancelledRow![2]).not.toMatch(/<c r="[JM]\d+"/);
  });

  it("Patrick (Gérant au bar, Caissier à la pharmacie) : seulement le bar, sans produits/clients", async () => {
    const f = await exportReportWorkbook(patrick.headers, new URLSearchParams("period=all"));
    const parts = xlsxParts(f.body);
    const names = sheetNames(parts);
    expect(names).not.toContain("Produits");
    expect(names).not.toContain("Clients");
    const txt = allText(parts);
    expect(txt).toContain("Glace du bar");
    expect(txt).not.toContain("Loyer siège"); // dépense société
    expect(txt).not.toContain("Pharmacie Santé"); // même pas dans la feuille Stock
    expect(txt).not.toContain("Boutique Likasi");
    // branch_id falsifié → 403, comme Rapports.
    await expect(exportReportWorkbook(patrick.headers, new URLSearchParams(`branchId=${br.pharma}`))).rejects.toMatchObject({ status: 403 });
    await expect(exportReportWorkbook(patrick.headers, new URLSearchParams(`branchId=${br.boutique}`))).rejects.toMatchObject({ status: 403 });
  });

  it("une autre entreprise : rien de Groupe Vanny, même en visant une succursale de Groupe Vanny", async () => {
    const f = await exportReportWorkbook(bob.headers, new URLSearchParams("period=all"));
    const txt = allText(xlsxParts(f.body));
    expect(f.fileName).toMatch(/^VANNY-autre-societe-all-/);
    expect(txt).toContain("Autre Société");
    for (const s of ["Groupe Vanny", "Eau 50cl", "Loyer siège", "Glace du bar", "Bar Le Palmier", "Olivia"]) expect(txt, s).not.toContain(s);
    await expect(exportReportWorkbook(bob.headers, new URLSearchParams(`branchId=${br.bar}`))).rejects.toMatchObject({ status: 403 });
  });

  it("une période inconnue retombe sur « Ce mois » (pas d'erreur, pas d'injection)", async () => {
    const f = await exportReportWorkbook(owner.headers, new URLSearchParams("period=%27%3Bdrop"));
    expect(f.fileName).toContain("-month-");
  });
});
