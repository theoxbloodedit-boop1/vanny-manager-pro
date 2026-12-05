import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool, withTenantDb } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { takeCapturedMails } from "../../src/server/email";
import { createCategory, listCategories } from "../../src/server/catalog";
import { getMe } from "../../src/server/me";
import { lockAtFor, resolveAccess } from "../../src/server/access";
import { mergeCrmSettings } from "../../src/server/platform-settings";
import { updateSubscription } from "../../src/server/platform";
import {
  adjustPeriod,
  crmOverview,
  recordPayment,
  reversePayment,
  setClientAccess,
  updateCrmSettings,
} from "../../src/server/platform-crm";

/**
 * F5 — sanctions + automatic read-only after the grace period, enforced in
 * the tenant app through authorize(). Real PostgreSQL, real roles.
 */

const TEST_SECRET = "access-integration-secret-not-for-prod-0123456789ab";
const ADMIN_EMAIL = "saas-admin@vanny.test";
const DAY = 86_400_000;
let admin: Pool;

async function signup(name: string, email: string) {
  const res = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  const mail = takeCapturedMails().filter((m) => m.to === email).pop();
  if (!mail?.token) throw new Error(`no verification mail for ${email}`);
  await getAuth().api.verifyEmail({ query: { token: mail.token } });
  return new Headers({ cookie });
}

const { APP_URL, AUTH_URL } = urlsFor("access");
let adminH: Headers;
let ownerH: Headers;
let otherH: Headers;
let orgId: string;
let otherOrgId: string;
let n = 0;

/** A real WRITE operation of the tenant app (categories.manage). */
const write = () => createCategory(ownerH, { name: `Catégorie ${++n}` });
/** A real READ operation of the tenant app (products.view). */
const read = () => listCategories(ownerH);

async function setPeriodEnd(id: string, end: Date, status = "trialing") {
  await admin.query(`UPDATE subscriptions SET current_period_end = $2, status = $3 WHERE org_id = $1`, [id, end, status]);
}

beforeAll(async () => {
  admin = await startPostgres("access");
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MAIL_TRANSPORT = "capture";
  process.env.PLATFORM_ADMIN_EMAILS = ADMIN_EMAIL;
  void getAuth();
  adminH = await signup("Admin SaaS", ADMIN_EMAIL);
  ownerH = await signup("Alice", "alice@shop.cd");
  orgId = (await runOnboarding(ownerH, { name: "Boutique A", slug: "shop-a", sector: "boutique", baseCurrency: "USD", firstBranchName: "Centre" })).orgId;
  otherH = await signup("Bob", "bob@shop.cd");
  otherOrgId = (await runOnboarding(otherH, { name: "Boutique B", slug: "shop-b", sector: "boutique", baseCurrency: "USD", firstBranchName: "Centre" })).orgId;
  await crmOverview(adminH, 30); // creates the trials + syncs the locks
}, 180_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

describe("pure rules", () => {
  it("resolveAccess: manual sanction wins, billing lock gives read-only only", () => {
    const now = new Date("2026-12-04T12:00:00Z");
    expect(resolveAccess("active", null, now)).toEqual({ level: "active", source: null });
    expect(resolveAccess("active", new Date("2026-12-05"), now).level).toBe("active");
    expect(resolveAccess("active", new Date("2026-12-01"), now)).toEqual({ level: "read_only", source: "billing" });
    expect(resolveAccess("read_only", null, now)).toEqual({ level: "read_only", source: "manual" });
    expect(resolveAccess("suspended", new Date("2026-12-01"), now)).toEqual({ level: "suspended", source: "manual" });
  });

  it("lockAtFor: due date + grace; free plan never; canceled at the due date", () => {
    const end = new Date("2026-12-10T00:00:00Z");
    expect(lockAtFor({ status: "trialing", amountMinor: 2500, currentPeriodEnd: end }, 7)!.toISOString()).toBe("2026-12-17T00:00:00.000Z");
    expect(lockAtFor({ status: "active", amountMinor: 0, currentPeriodEnd: end }, 7)).toBeNull();
    expect(lockAtFor({ status: "canceled", amountMinor: 2500, currentPeriodEnd: end }, 7)).toEqual(end);
    expect(lockAtFor({ status: "suspended", amountMinor: 2500, currentPeriodEnd: end }, 7)!.getTime()).toBe(0);
  });

  it("settings: invalid stored fields fall back to defaults, field by field", () => {
    const s = mergeCrmSettings({ trialDays: 14, graceDays: -3, plans: { pro: { amountMinor: 1500, seats: 3 }, enterprise: "x" } });
    expect(s.trialDays).toBe(14);
    expect(s.graceDays).toBe(7);
    expect(s.plans.pro).toEqual({ amountMinor: 1500, seats: 3, amountCdfMinor: 0 });
    expect(s.plans.enterprise).toEqual({ amountMinor: 2500, seats: 50, amountCdfMinor: 0 });
  });
});

describe("automatic read-only (billing)", () => {
  it("a client in trial works normally and sees no restriction", async () => {
    await expect(write()).resolves.toBeTruthy();
    const me = await getMe(ownerH);
    expect(me.access?.level).toBe("active");
  });

  it("trial ended but still in the grace period → warning, still allowed", async () => {
    await setPeriodEnd(orgId, new Date(Date.now() - 2 * DAY));
    await crmOverview(adminH, 30); // sync
    await expect(write()).resolves.toBeTruthy();
    const me = await getMe(ownerH);
    expect(me.access?.level).toBe("active");
    expect(me.access?.banner?.tone).toBe("warning");
    expect(me.access?.banner?.message).toMatch(/lecture seule dans 5 jours/);
  });

  it("after the grace period → read-only: reads OK, writes refused (403 ORG_READ_ONLY)", async () => {
    await setPeriodEnd(orgId, new Date(Date.now() - 8 * DAY));
    await crmOverview(adminH, 30);
    await expect(read()).resolves.toBeInstanceOf(Array);
    await expect(write()).rejects.toMatchObject({ reason: "ORG_READ_ONLY", status: 403 });
    const me = await getMe(ownerH);
    expect(me.access).toMatchObject({ level: "read_only", source: "billing" });
    expect(me.access?.banner?.tone).toBe("danger");
    // The other client is not affected.
    await expect(createCategory(otherH, { name: "OK" })).resolves.toBeTruthy();
    const o = await crmOverview(adminH, 30);
    expect(o.accessCounts.readOnly).toBe(1);
    expect(o.clients.find((c) => c.orgId === otherOrgId)!.access.level).toBe("active");
    expect(o.clients.find((c) => c.orgId === orgId)!.access).toMatchObject({ level: "read_only", source: "billing" });
  });

  it("recording a payment lifts the read-only immediately", async () => {
    const r = await recordPayment(adminH, orgId, { amount: 25, currency: "USD", method: "mpesa", months: 1, reference: "MP1" });
    await expect(write()).resolves.toBeTruthy();
    expect((await getMe(ownerH)).access?.level).toBe("active");
    // Reversing that payment removes the month again → back to read-only.
    await reversePayment(adminH, r.paymentId, { reason: "Erreur de saisie" });
    await expect(write()).rejects.toMatchObject({ reason: "ORG_READ_ONLY" });
    await expect(reversePayment(adminH, r.paymentId, { reason: "Encore" })).rejects.toMatchObject({ code: "ALREADY_REVERSED" });
    const o = await crmOverview(adminH, 30);
    const pays = o.payments.filter((p) => p.orgId === orgId);
    expect(pays.find((p) => p.id === r.paymentId)!.reversed).toBe(true);
    expect(pays.find((p) => p.reversalOf === r.paymentId)!.amountMinor).toBe(-2500);
    expect(o.clients.find((c) => c.orgId === orgId)!.paidUsd).toBe(0);
  });

  it("adjusting the due date (offered days) also lifts it, and is audited", async () => {
    const r = await adjustPeriod(adminH, orgId, { days: 10, reason: "Geste commercial" });
    expect(r.deltaDays).toBeGreaterThan(0);
    await expect(write()).resolves.toBeTruthy();
    const ev = await admin.query(`SELECT reason FROM billing_events WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`, [orgId]);
    expect(ev.rows[0].reason).toMatch(/Échéance ajustée .* Geste commercial/);
    await expect(adjustPeriod(adminH, orgId, { days: 3, until: new Date().toISOString(), reason: "deux" })).rejects.toThrow();
  });

  it("changing the grace period in the settings re-syncs every client", async () => {
    await setPeriodEnd(orgId, new Date(Date.now() - 3 * DAY), "active");
    await crmOverview(adminH, 30);
    await expect(write()).resolves.toBeTruthy(); // 3 days late, grace 7
    const { settings } = await crmOverview(adminH, 30);
    await updateCrmSettings(adminH, { ...settings, graceDays: 2 });
    await expect(write()).rejects.toMatchObject({ reason: "ORG_READ_ONLY" });
    await updateCrmSettings(adminH, { ...settings, graceDays: 7 });
    await expect(write()).resolves.toBeTruthy();
  });

  it("the free plan is never locked", async () => {
    await updateSubscription(adminH, orgId, { plan: "free", amountMinor: 0, reason: "Passage gratuit" });
    await setPeriodEnd(orgId, new Date(Date.now() - 60 * DAY), "active");
    await crmOverview(adminH, 30);
    await expect(write()).resolves.toBeTruthy();
    await updateSubscription(adminH, orgId, { plan: "pro", amountMinor: 2500, reason: "Retour Pro" });
    await setPeriodEnd(orgId, new Date(Date.now() + 20 * DAY), "active");
    await crmOverview(adminH, 30);
  });
});

describe("manual sanctions", () => {
  it("read-only by the admin: message shown, writes refused, reads allowed", async () => {
    await setClientAccess(adminH, orgId, { level: "read_only", reason: "Abus signalé", note: "Merci de nous appeler." });
    await expect(read()).resolves.toBeInstanceOf(Array);
    await expect(write()).rejects.toMatchObject({ reason: "ORG_READ_ONLY" });
    await expect(write()).rejects.toThrow(/Merci de nous appeler/);
    const me = await getMe(ownerH);
    expect(me.access).toMatchObject({ level: "read_only", source: "manual", note: "Merci de nous appeler." });
  });

  it("suspended: every operation refused, even reads", async () => {
    await setClientAccess(adminH, orgId, { level: "suspended", reason: "Fraude" });
    await expect(read()).rejects.toMatchObject({ reason: "ORG_SUSPENDED" });
    await expect(write()).rejects.toMatchObject({ reason: "ORG_SUSPENDED" });
    expect((await getMe(ownerH)).access?.level).toBe("suspended"); // /api/me still works (banner)
  });

  it("restoring access works, and every change is in the ledger + timeline", async () => {
    await setClientAccess(adminH, orgId, { level: "active", reason: "Situation réglée" });
    await expect(write()).resolves.toBeTruthy();
    const ev = await admin.query(
      `SELECT reason FROM billing_events WHERE org_id = $1 AND reason LIKE 'Accès :%' ORDER BY created_at`,
      [orgId],
    );
    expect(ev.rows.map((r) => r.reason.split(" — ")[0])).toEqual([
      "Accès : Accès normal → Lecture seule",
      "Accès : Lecture seule → Suspendu",
      "Accès : Suspendu → Accès normal",
    ]);
    const notes = await admin.query(`SELECT count(*)::int AS n FROM platform_client_notes WHERE org_id = $1 AND kind = 'sanction'`, [orgId]);
    expect(notes.rows[0].n).toBe(3);
  });

  it("a payment can lift a manual sanction in the same action", async () => {
    await setClientAccess(adminH, orgId, { level: "read_only", reason: "Relance" });
    await recordPayment(adminH, orgId, { amount: 25, currency: "USD", method: "cash", months: 1, liftSanction: true });
    await expect(write()).resolves.toBeTruthy();
  });

  it("only a platform admin can sanction", async () => {
    await expect(setClientAccess(ownerH, orgId, { level: "active", reason: "Je me débloque" })).rejects.toMatchObject({ status: 403 });
    await expect(updateCrmSettings(ownerH, {})).rejects.toBeTruthy();
  });

  it("DB guard: a tenant connection can never change its own access state", async () => {
    await setClientAccess(adminH, orgId, { level: "read_only", reason: "Test garde" });
    await expect(
      withTenantDb(orgId, async (_db, client) => {
        await client.query(`UPDATE organizations SET status = 'active', billing_lock_at = NULL`);
      }),
    ).rejects.toThrow(/managed by the platform/);
    // Other columns stay editable by the tenant (e.g. timezone).
    await withTenantDb(orgId, async (_db, client) => {
      await client.query(`UPDATE organizations SET timezone = 'Africa/Lubumbashi'`);
    });
    await setClientAccess(adminH, orgId, { level: "active", reason: "Fin du test" });
  });
});

describe("settings", () => {
  it("new prices and trial apply to new clients", async () => {
    const { settings } = await crmOverview(adminH, 30);
    await updateCrmSettings(adminH, {
      ...settings,
      trialDays: 14,
      plans: { ...settings.plans, enterprise: { amountMinor: 1500, seats: 4 } }, // trial runs on Illimité
      supportPhone: "+243 970 000 000",
    });
    const h = await signup("Carla", "carla@shop.cd");
    const c = await runOnboarding(h, { name: "Boutique C", slug: "shop-c", sector: "boutique", baseCurrency: "USD", firstBranchName: "Centre" });
    const o = await crmOverview(adminH, 30);
    const sub = o.clients.find((x) => x.orgId === c.orgId)!.subscription!;
    expect(sub.amountMinor).toBe(1500);
    expect(sub.seats).toBe(4);
    expect(sub.daysLeft).toBeGreaterThanOrEqual(13);
    expect(sub.daysLeft).toBeLessThanOrEqual(14);
    expect(o.plansCatalog.find((p) => p.code === "enterprise")!.amountMinor).toBe(1500);
    expect(sub.plan).toBe("enterprise");
    expect((await getMe(h)).access?.supportPhone).toBe("+243 970 000 000");
    // « Abonnement » menu + overview card: the owner sees the trial days left.
    expect((await getMe(h)).access).toMatchObject({ trialing: true, daysLeft: 14 });
    await expect(updateCrmSettings(adminH, { ...settings, graceDays: 500 })).rejects.toThrow();
  });
});

describe("paying during the free trial keeps the remaining free days", () => {
  it("1 month paid on day 5 of the trial → ends 1 month AFTER the trial end", async () => {
    const trialEnd = new Date(Date.now() + 10 * 86_400_000);
    trialEnd.setMilliseconds(0);
    await admin.query(`UPDATE subscriptions SET current_period_end = $2, status = 'trialing' WHERE org_id = $1`, [orgId, trialEnd]);
    await recordPayment(adminH, orgId, { amount: 5, currency: "USD", method: "mpesa", months: 1, reference: "TRIAL-EARLY" });
    const r = await admin.query(`SELECT status, current_period_end FROM subscriptions WHERE org_id = $1`, [orgId]);
    const expected = new Date(trialEnd);
    expected.setUTCMonth(expected.getUTCMonth() + 1);
    expect(r.rows[0].status).toBe("active");
    expect(Math.abs(new Date(r.rows[0].current_period_end).getTime() - expected.getTime())).toBeLessThan(3 * 86_400_000);
    expect(new Date(r.rows[0].current_period_end).getTime()).toBeGreaterThan(trialEnd.getTime() + 27 * 86_400_000);
  });

  it("an EXPIRED trial: the paid month starts today", async () => {
    await admin.query(`UPDATE subscriptions SET current_period_end = now() - interval '3 days', status = 'trialing' WHERE org_id = $1`, [orgId]);
    await recordPayment(adminH, orgId, { amount: 5, currency: "USD", method: "mpesa", months: 1, reference: "TRIAL-LATE" });
    const r = await admin.query(`SELECT current_period_end FROM subscriptions WHERE org_id = $1`, [orgId]);
    const days = (new Date(r.rows[0].current_period_end).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(27);
    expect(days).toBeLessThan(32);
  });
});
