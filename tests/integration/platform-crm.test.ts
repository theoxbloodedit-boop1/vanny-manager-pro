import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { takeCapturedMails } from "../../src/server/email";
import { updateSubscription } from "../../src/server/platform";
import {
  addClientNote,
  addMonths,
  completeTask,
  crmClientDetail,
  crmOverview,
  effectiveStatus,
  extendTrial,
  recordPayment,
} from "../../src/server/platform-crm";

/**
 * SaaS CRM (platform admin console) — real PostgreSQL, real roles
 * (auth_app = control plane, tenant_app = RLS-enforced tenant runtime).
 */

const TEST_SECRET = "crm-integration-secret-not-for-prod-0123456789abcdef";
const ADMIN_EMAIL = "saas-admin@vanny.test";
let admin: Pool;

async function signup(name: string, email: string, verify = true) {
  const res = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  if (verify) {
    const mail = takeCapturedMails().filter((m) => m.to === email).pop();
    if (!mail?.token) throw new Error(`no verification mail for ${email}`);
    await getAuth().api.verifyEmail({ query: { token: mail.token } });
  }
  return new Headers({ cookie });
}

async function onboard(headers: Headers, slug: string) {
  return runOnboarding(headers, {
    name: `Boutique ${slug}`,
    slug,
    sector: "boutique",
    baseCurrency: "USD",
    firstBranchName: "Centre",
  });
}

async function insertSale(orgId: string, branchId: string, totalMinor: number, currency: "USD" | "CDF", daysAgo: number) {
  await admin.query(
    `INSERT INTO sales (org_id, branch_id, seller_member_id, total_minor, currency, created_at)
     VALUES ($1, $2, 'seller', $3, $4, now() - ($5::int * interval '1 day'))`,
    [orgId, branchId, totalMinor, currency, daysAgo],
  );
}

const { APP_URL, AUTH_URL } = urlsFor("crm");

let adminH: Headers;
let ownerA: Headers;
let orgA: { orgId: string; branchId: string };
let orgB: { orgId: string; branchId: string };

beforeAll(async () => {
  admin = await startPostgres("crm");
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MAIL_TRANSPORT = "capture";
  process.env.PLATFORM_ADMIN_EMAILS = ADMIN_EMAIL;
  process.env.PLATFORM_TRIAL_DAYS = "30";
  void getAuth();

  adminH = await signup("Admin SaaS", ADMIN_EMAIL);
  ownerA = await signup("Alice", "alice@shop-a.cd");
  orgA = await onboard(ownerA, "shop-a");
  const ownerB = await signup("Bob", "bob@shop-b.cd");
  orgB = await onboard(ownerB, "shop-b");
}, 180_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

describe("pure helpers", () => {
  it("effectiveStatus distinguishes expired trials and overdue renewals", () => {
    const now = new Date("2026-12-04T10:00:00Z");
    const past = new Date("2026-12-01T00:00:00Z");
    const future = new Date("2026-12-20T00:00:00Z");
    expect(effectiveStatus("trialing", future, now)).toBe("trialing");
    expect(effectiveStatus("trialing", past, now)).toBe("trial_expired");
    expect(effectiveStatus("active", future, now)).toBe("active");
    expect(effectiveStatus("active", past, now)).toBe("renewal_due");
    expect(effectiveStatus("suspended", future, now)).toBe("suspended");
  });

  it("addMonths is end-of-month safe", () => {
    expect(addMonths(new Date("2026-01-31T12:00:00Z"), 1).toISOString().slice(0, 10)).toBe("2026-02-28");
    expect(addMonths(new Date("2026-12-04T12:00:00Z"), 12).toISOString().slice(0, 10)).toBe("2027-12-04");
  });
});

describe("existing console bug: creating a subscription", () => {
  it("updateSubscription can CREATE a subscription for an org that has none (FK fixed)", async () => {
    const r = await updateSubscription(adminH, orgB.orgId, { plan: "enterprise", reason: "Contrat signé" });
    expect(r.subscription.plan).toBe("enterprise");
    const ev = await admin.query(
      `SELECT e.action FROM billing_events e JOIN subscriptions s ON s.id = e.subscription_id WHERE s.org_id = $1`,
      [orgB.orgId],
    );
    expect(ev.rows.map((x) => x.action)).toEqual(["created"]);
  });
});

describe("existing console bugs: returned action + free price", () => {
  it("returns the action actually written to the ledger, and accepts a 0 price", async () => {
    const seats = await updateSubscription(adminH, orgB.orgId, { seats: 7, reason: "Ajout de vendeurs" });
    expect(seats.action).toBe("seats_changed");
    const free = await updateSubscription(adminH, orgB.orgId, { amountMinor: 0, reason: "Geste commercial" });
    expect(free.action).toBe("amount_changed");
    expect(free.subscription.amountMinor).toBe(0);
    const ev = await admin.query(
      `SELECT action FROM billing_events WHERE org_id = $1 ORDER BY created_at DESC LIMIT 2`,
      [orgB.orgId],
    );
    expect(ev.rows.map((r) => r.action)).toEqual(["amount_changed", "seats_changed"]);
    // Restore the fixture used by later tests.
    await updateSubscription(adminH, orgB.orgId, { seats: 20, amountMinor: 10000, reason: "Retour au tarif" });
  });
});

describe("access control", () => {
  it("a verified user who is not a platform admin gets 403", async () => {
    await expect(crmOverview(ownerA, 30)).rejects.toMatchObject({ status: 403 });
    await expect(crmClientDetail(ownerA, orgA.orgId)).rejects.toMatchObject({ status: 403 });
    await expect(
      recordPayment(ownerA, orgA.orgId, { amount: 25, currency: "USD", method: "mpesa", months: 1 }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("no session → 401", async () => {
    await expect(crmOverview(new Headers(), 30)).rejects.toMatchObject({ status: 401 });
  });

  it("the tenant runtime role can neither read nor write CRM tables (RLS, no policy)", async () => {
    const tenant = new Pool({ connectionString: APP_URL, max: 1 });
    tenant.on("error", () => {});
    try {
      await admin.query(
        `INSERT INTO platform_payments (id, org_id, amount_minor, currency, method, months, paid_at, operator_id)
         VALUES (gen_random_uuid(), $1, 100, 'USD', 'cash', 1, now(), 'probe')`,
        [orgA.orgId],
      );
      // RLS hides every row — or, with production grants, the read is refused.
      const n = await tenant
        .query(`SELECT count(*)::int AS n FROM platform_payments`)
        .then((r) => r.rows[0].n as number, (e: Error) => (/permission denied/.test(e.message) ? 0 : Promise.reject(e)));
      expect(n).toBe(0);
      await expect(
        tenant.query(
          `INSERT INTO platform_client_notes (id, org_id, operator_id, kind, body) VALUES (gen_random_uuid(), $1, 'x', 'note', 'x')`,
          [orgA.orgId],
        ),
      ).rejects.toThrow();
    } finally {
      await tenant.end();
      // The probe row is append-only; remove it as superuser by disabling the trigger.
      await admin.query(`ALTER TABLE platform_payments DISABLE TRIGGER platform_payments_append_only`);
      await admin.query(`DELETE FROM platform_payments WHERE operator_id = 'probe'`);
      await admin.query(`ALTER TABLE platform_payments ENABLE TRIGGER platform_payments_append_only`);
    }
  });
});

describe("overview", () => {
  it("gives every org without a subscription a free trial, once (idempotent, audited)", async () => {
    const o1 = await crmOverview(adminH, 30);
    const a = o1.clients.find((c) => c.orgId === orgA.orgId)!;
    expect(a.subscription).toMatchObject({ plan: "enterprise", status: "trialing", effectiveStatus: "trialing" });
    expect(a.subscription!.daysLeft).toBeGreaterThanOrEqual(29);
    // B kept the subscription created through the console (never overwritten).
    expect(o1.clients.find((c) => c.orgId === orgB.orgId)!.subscription!.plan).toBe("enterprise");
    await crmOverview(adminH, 30);
    const ev = await admin.query(
      `SELECT operator_id FROM billing_events WHERE org_id = $1 AND action = 'created'`,
      [orgA.orgId],
    );
    expect(ev.rows).toEqual([{ operator_id: "system" }]);
    const log = await admin.query(`SELECT count(*)::int AS n FROM platform_access_log WHERE detail LIKE 'crm overview%'`);
    expect(log.rows[0].n).toBeGreaterThanOrEqual(2);
    expect(o1.plans).toMatchObject({ pro: 0, duo: 0, enterprise: 2 });
    expect(o1.capabilities).toMatchObject({ activity: true, payments: true, notes: true });
  });

  it("reports owner contact and tenant activity as aggregates only", async () => {
    await insertSale(orgA.orgId, orgA.branchId, 1500, "USD", 0);
    await insertSale(orgA.orgId, orgA.branchId, 2500, "USD", 2);
    await insertSale(orgA.orgId, orgA.branchId, 50000, "CDF", 3);
    await insertSale(orgA.orgId, orgA.branchId, 999, "USD", 45); // previous period (7d? no: 30d window → 30-60d)
    const o = await crmOverview(adminH, 30);
    const a = o.clients.find((c) => c.orgId === orgA.orgId)!;
    expect(a.owner).toMatchObject({ name: "Alice", email: "alice@shop-a.cd" });
    expect(a.activity.sales30).toBe(3);
    expect(a.activity.usd30).toBe(4000);
    expect(a.activity.cdf30).toBe(50000);
    expect(a.activity.lastSaleAt).not.toBeNull();
    expect(a.health).toBe("active");
    expect(o.kpis.sales.value).toBe(3);
    expect(o.kpis.sales.previous).toBe(1);
    expect(o.kpis.sales.usd).toBe(4000);
    expect(o.kpis.activeClients.value).toBe(1);
    expect(o.kpis.sales.series).toHaveLength(30);
    expect(o.kpis.sales.series.reduce((s, n) => s + n, 0)).toBe(3);
    // Nothing row-level leaks: no sale ids, customers or products in the payload.
    expect(JSON.stringify(o)).not.toMatch(/seller_member_id|customer_id|"seller"/);
  });

  it("health follows real usage (sales), not logins", async () => {
    // orgB: no sale at all, created 20 days ago, owner logged in recently.
    await admin.query(`UPDATE organizations SET created_at = now() - interval '20 days' WHERE id = $1`, [orgB.orgId]);
    const o = await crmOverview(adminH, 30);
    const b = o.clients.find((c) => c.orgId === orgB.orgId)!;
    expect(b.activity.lastSaleAt).toBeNull();
    expect(b.activity.lastSeenAt).not.toBeNull(); // logged in…
    expect(b.health).toBe("at_risk"); // …but never sold: not "active"
    await admin.query(`UPDATE organizations SET created_at = now() WHERE id = $1`, [orgB.orgId]);
  });

  it("rejects an unknown period by falling back to 30 days", async () => {
    const o = await crmOverview(adminH, "999");
    expect(o.periodDays).toBe(30);
  });
});

describe("payments", () => {
  it("validates input", async () => {
    await expect(
      recordPayment(adminH, orgA.orgId, { amount: -5, currency: "USD", method: "mpesa", months: 1 }),
    ).rejects.toThrow();
    await expect(
      recordPayment(adminH, orgA.orgId, { amount: 10, currency: "EUR", method: "mpesa", months: 1 }),
    ).rejects.toThrow();
    await expect(
      recordPayment(adminH, orgA.orgId, { amount: 10.5, currency: "CDF", method: "cash", months: 1 }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_AMOUNT" });
    await expect(
      recordPayment(adminH, "00000000-0000-7000-8000-000000000000", { amount: 10, currency: "USD", method: "cash", months: 1 }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("records a payment: subscription active for 1 month, ledger + payment rows in one go", async () => {
    // Trial already over → the paid month starts today (paying DURING a trial
    // keeps the free days: covered in crm-access.test.ts).
    await admin.query(`UPDATE subscriptions SET current_period_end = now() - interval '1 day' WHERE org_id = $1`, [orgA.orgId]);
    const before = Date.now();
    const r = await recordPayment(adminH, orgA.orgId, {
      amount: 25,
      currency: "USD",
      method: "mpesa",
      reference: "MP241204.1234",
      months: 1,
    });
    expect(r.subscription.status).toBe("active");
    const end = new Date(r.subscription.periodEnd).getTime();
    expect(end).toBeGreaterThan(before + 27 * 86_400_000);
    expect(end).toBeLessThan(before + 32 * 86_400_000);

    const pay = await admin.query(`SELECT amount_minor, currency, method, reference FROM platform_payments WHERE org_id = $1`, [orgA.orgId]);
    expect(pay.rows).toEqual([{ amount_minor: "2500", currency: "USD", method: "mpesa", reference: "MP241204.1234" }]);
    const ev = await admin.query(
      `SELECT reason, new_status FROM billing_events WHERE org_id = $1 AND action = 'period_renewed'`,
      [orgA.orgId],
    );
    expect(ev.rows[0].new_status).toBe("active");
    expect(ev.rows[0].reason).toContain("M-Pesa");
    expect(ev.rows[0].reason).toContain("MP241204.1234");
  });

  it("a second payment while paid up EXTENDS from the current end (no lost days)", async () => {
    const prevEnd = (await admin.query(`SELECT current_period_end FROM subscriptions WHERE org_id = $1`, [orgA.orgId])).rows[0]
      .current_period_end as Date;
    const r = await recordPayment(adminH, orgA.orgId, { amount: 50000, currency: "CDF", method: "cash", months: 2 });
    expect(r.subscription.periodEnd.slice(0, 10)).toBe(addMonths(prevEnd, 2).toISOString().slice(0, 10));
  });

  it("payments are append-only at the database level", async () => {
    await expect(admin.query(`UPDATE platform_payments SET amount_minor = 1`)).rejects.toThrow(/append-only/);
    await expect(admin.query(`DELETE FROM platform_payments`)).rejects.toThrow(/append-only/);
  });

  it("overview reflects revenue: collected, MRR, paying clients", async () => {
    const o = await crmOverview(adminH, 30);
    expect(o.kpis.collected.value).toBe(2500);
    expect(o.kpis.collected.cdf).toBe(50000);
    expect(o.revenue.mrrUsd).toBe(2500); // A: Pro active
    expect(o.revenue.payingClients).toBe(1);
    expect(o.payments).toHaveLength(2);
    const a = o.clients.find((c) => c.orgId === orgA.orgId)!;
    expect(a.subscription!.effectiveStatus).toBe("active");
    expect(a.paidUsd).toBe(2500);
  });
});

describe("trial extension", () => {
  it("extends a trial, refuses for a non-trial client", async () => {
    await updateSubscription(adminH, orgB.orgId, { status: "trialing", reason: "Remise en essai" });
    const before = (await admin.query(`SELECT current_period_end FROM subscriptions WHERE org_id = $1`, [orgB.orgId])).rows[0]
      .current_period_end as Date;
    const r = await extendTrial(adminH, orgB.orgId, { days: 14, reason: "Demande du client" });
    expect(new Date(r.periodEnd).getTime() - before.getTime()).toBe(14 * 86_400_000);
    await expect(extendTrial(adminH, orgA.orgId, { days: 7, reason: "test" })).rejects.toMatchObject({
      status: 409,
      code: "NOT_IN_TRIAL",
    });
  });
});

describe("follow-up (notes & tasks)", () => {
  let taskId: string;

  it("a task needs a due date; notes and tasks show in the client file and the overview", async () => {
    await expect(addClientNote(adminH, orgA.orgId, { kind: "task", body: "Relancer" })).rejects.toMatchObject({
      status: 400,
      code: "DUE_DATE_REQUIRED",
    });
    await addClientNote(adminH, orgA.orgId, { kind: "call", body: "Appel de bienvenue, très satisfait" });
    const due = new Date(Date.now() + 2 * 86_400_000).toISOString();
    taskId = (await addClientNote(adminH, orgA.orgId, { kind: "task", body: "Proposer le plan Entreprise", dueAt: due })).id;

    const d = await crmClientDetail(adminH, orgA.orgId);
    expect(d.notes.map((n) => n.kind).sort()).toEqual(["call", "task"]);
    expect(d.notes[0]!.operatorName).toBe("Admin SaaS");
    expect(d.payments).toHaveLength(2);
    expect(d.salesSeries).toHaveLength(30);
    expect(d.members[0]).toMatchObject({ name: "Alice", role: "owner" });
    const o = await crmOverview(adminH, 30);
    expect(o.tasks.map((t) => t.id)).toEqual([taskId]);
    expect(o.clients.find((c) => c.orgId === orgA.orgId)!.openTasks).toBe(1);
  });

  it("completing a task removes it from the open list; completing twice → 404", async () => {
    await completeTask(adminH, taskId);
    expect((await crmOverview(adminH, 30)).tasks).toHaveLength(0);
    await expect(completeTask(adminH, taskId)).rejects.toMatchObject({ status: 404 });
  });

  it("client file read is audited as org_detail", async () => {
    const r = await admin.query(
      `SELECT count(*)::int AS n FROM platform_access_log WHERE action = 'org_detail' AND org_id = $1 AND detail = 'crm client file'`,
      [orgA.orgId],
    );
    expect(r.rows[0].n).toBeGreaterThanOrEqual(1);
  });
});

describe("graceful degradation (migration 0020 not applied / grant missing)", () => {
  it("the console still loads; payment recording says what is missing (503)", async () => {
    await admin.query(`REVOKE SELECT, INSERT ON platform_payments FROM auth_app`);
    await admin.query(`REVOKE SELECT, INSERT, UPDATE ON platform_client_notes FROM auth_app`);
    try {
      const o = await crmOverview(adminH, 30);
      expect(o.capabilities.payments).toBe(false);
      expect(o.capabilities.notes).toBe(false);
      expect(o.capabilities.warnings.join(" ")).toContain("0020");
      expect(o.clients).toHaveLength(2);
      await expect(
        recordPayment(adminH, orgA.orgId, { amount: 25, currency: "USD", method: "mpesa", months: 1 }),
      ).rejects.toMatchObject({ status: 503, code: "MIGRATION_REQUIRED" });
      const d = await crmClientDetail(adminH, orgA.orgId);
      expect(d.notes).toEqual([]);
    } finally {
      await admin.query(`GRANT SELECT, INSERT ON platform_payments TO auth_app`);
      await admin.query(`GRANT SELECT, INSERT, UPDATE ON platform_client_notes TO auth_app`);
    }
  });
});
