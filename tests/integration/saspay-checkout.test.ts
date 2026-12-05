import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { takeCapturedMails } from "../../src/server/email";
import { createCategory } from "../../src/server/catalog";
import { createActivity, updateActivity } from "../../src/server/catalog-engine";
import { limitMessage } from "../../src/server/plan-limits";
import { getMe } from "../../src/server/me";
import { crmOverview, setClientAccess, updateCrmSettings } from "../../src/server/platform-crm";
import { readCrmSettings } from "../../src/server/platform-settings";
import { getAuthDb } from "../../src/auth/db";
import { signWebhook } from "../../src/server/saspay";
import { billingPage, checkoutState, handleSasPayWebhook, startCheckout } from "../../src/server/subscription-checkout";

/**
 * Online subscription payment through SasPay, end to end, against a FAKE
 * SasPay server (same JSON envelopes as the real API) and a real PostgreSQL.
 * Money rules: renewed only after re-verification with the provider, exact
 * amount + currency, never twice for the same provider transaction.
 */

const TEST_SECRET = "saspay-integration-secret-not-for-prod-0123456789";
const ADMIN_EMAIL = "saas-admin@vanny.test";
const WEBHOOK_SECRET = "whsec_integration";
const DAY = 86_400_000;
let admin: Pool;

// --------------------------------------------------------------- fake SasPay
interface FakeSession {
  id: string;
  body: Record<string, unknown>;
  status: "PENDING" | "PAID" | "EXPIRED" | "CANCELLED";
  txId: string | null;
  payment?: { status: string; requested_amount: string; net_amount: string; currency: string };
}
const sessions = new Map<string, FakeSession>();
const requests: { method: string; path: string; auth: string | undefined }[] = [];
let server: Server;
let seq = 0;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}

function send(res: import("node:http").ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function startFakeSasPay(): Promise<string> {
  server = createServer(async (req, res) => {
    const path = req.url ?? "";
    requests.push({ method: req.method ?? "", path, auth: req.headers.authorization });
    if (req.headers.authorization !== "Bearer sk_test_fake") return send(res, 401, { success: false, code: 401, error: { message: "Invalid API key", code: "authentication_failed" } });
    if (req.method === "POST" && path === "/api/v1/checkout-sessions/") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const id = `cs_${++seq}`;
      sessions.set(id, { id, body, status: "PENDING", txId: null });
      return send(res, 201, { success: true, code: 201, data: { id, checkout_url: `https://sandbox-checkout.saspay.me/pay/${id}`, status: "PENDING" } });
    }
    let m = /^\/api\/v1\/checkout-sessions\/([^/]+)\/status\/$/.exec(path);
    if (req.method === "GET" && m) {
      const s = sessions.get(m[1]!);
      if (!s) return send(res, 404, { success: false, code: 404, error: { message: "Not found", code: "not_found" } });
      return send(res, 200, {
        success: true,
        code: 200,
        data: { id: s.id, status: s.status, transaction_id: s.txId, transaction_status: s.payment?.status ?? null, transaction_reference: s.txId ? `REF-${s.txId}` : null },
      });
    }
    m = /^\/api\/v1\/payments\/([^/]+)\/verify\/$/.exec(path);
    if (req.method === "GET" && m) {
      const s = [...sessions.values()].find((x) => x.txId === m![1]);
      if (!s?.payment) return send(res, 404, { success: false, code: 404, error: { message: "Not found", code: "not_found" } });
      return send(res, 200, { success: true, code: 200, data: { id: s.txId, reference: `REF-${s.txId}`, flow_direction: "INBOUND", ...s.payment } });
    }
    send(res, 404, { success: false, code: 404, error: { message: "Unknown route", code: "not_found" } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

/** The customer pays on SasPay's page (net = amount minus VANNY-paid fees). */
function pay(sessionId: string, opts: { amount?: string; currency?: string; txId?: string } = {}) {
  const s = sessions.get(sessionId)!;
  const amount = opts.amount ?? String(s.body.amount);
  s.status = "PAID";
  s.txId = opts.txId ?? `tx_${sessionId}`;
  s.payment = { status: "SUCCESS", requested_amount: amount, net_amount: (Number(amount) * 0.97).toFixed(2), currency: opts.currency ?? String(s.body.currency) };
}

function webhook(body: unknown, opts: { secret?: string; ageSeconds?: number } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000) - (opts.ageSeconds ?? 0));
  return new Request("http://localhost/api/webhooks/saspay", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-webhook-event": "transaction.success",
      "x-webhook-timestamp": ts,
      "x-webhook-signature": signWebhook(opts.secret ?? WEBHOOK_SECRET, ts, raw),
    },
    body: raw,
  });
}

// --------------------------------------------------------------- app setup
async function signup(name: string, email: string) {
  const res = (await getAuth().api.signUpEmail({ body: { name, email, password: "S3cure!pass" }, asResponse: true, returnHeaders: true })) as unknown as Response;
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  const mail = takeCapturedMails().filter((m) => m.to === email).pop();
  if (!mail?.token) throw new Error(`no verification mail for ${email}`);
  await getAuth().api.verifyEmail({ query: { token: mail.token } });
  return new Headers({ cookie });
}

const { APP_URL, AUTH_URL } = urlsFor("saspay");
let adminH: Headers;
let ownerH: Headers;
let otherH: Headers;
let orgId: string;
let proUsd: number;
const q = (sql: string, params: unknown[] = []) => admin.query(sql, params).then((r) => r.rows);
const periodEnd = async (id: string) => new Date((await q(`SELECT current_period_end FROM subscriptions WHERE org_id = $1`, [id]))[0].current_period_end);
const payments = async (id: string) => q(`SELECT * FROM platform_payments WHERE org_id = $1 ORDER BY created_at`, [id]);
const sessionOf = async (checkoutId: string) => (await q(`SELECT provider_session_id FROM subscription_checkouts WHERE id = $1`, [checkoutId]))[0].provider_session_id as string;

beforeAll(async () => {
  admin = await startPostgres("saspay");
  admin.on("error", () => {});
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.APP_PRODUCTION_URL = "https://app.vanny.test";
  process.env.MAIL_TRANSPORT = "capture";
  process.env.PLATFORM_ADMIN_EMAILS = ADMIN_EMAIL;
  delete process.env.SASPAY_API_KEY;
  delete process.env.SASPAY_ENV;
  void getAuth();
  adminH = await signup("Admin SaaS", ADMIN_EMAIL);
  ownerH = await signup("Alice", "alice@shop.cd");
  orgId = (await runOnboarding(ownerH, { name: "Boutique A", slug: "shop-a", sector: "boutique", baseCurrency: "USD", firstBranchName: "Centre" })).orgId;
  otherH = await signup("Bob", "bob@shop.cd");
  await runOnboarding(otherH, { name: "Boutique B", slug: "shop-b", sector: "boutique", baseCurrency: "USD", firstBranchName: "Centre" });
  await crmOverview(adminH, 30);
  const { settings } = await readCrmSettings(getAuthDb());
  proUsd = settings.plans.pro.amountMinor;
  // FC price typed in the console (never converted from USD).
  await updateCrmSettings(adminH, { ...settings, supportPhone: "+243 970 000 000", plans: { ...settings.plans, pro: { ...settings.plans.pro, amountCdfMinor: 70_000 } } });
}, 180_000);

afterAll(async () => {
  for (const k of ["SASPAY_API_KEY", "SASPAY_ENV", "SASPAY_WEBHOOK_SECRET", "SASPAY_API_BASE_OVERRIDE", "APP_PRODUCTION_URL"]) delete process.env[k];
  server?.close();
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

describe("SasPay not configured", () => {
  it("the page says 'bientôt disponible' and starting a payment is refused", async () => {
    const page = await billingPage(ownerH);
    expect(page.enabled).toBe(false);
    expect(page.unavailable).toBe("not_configured");
    expect((await getMe(ownerH)).access?.canPayOnline).toBe(false);
    await expect(startCheckout(ownerH, { plan: "pro", months: 1, currency: "USD" })).rejects.toMatchObject({ status: 503 });
  });
});

describe("SasPay online payment", () => {
  let firstId: string;

  beforeAll(async () => {
    process.env.SASPAY_API_BASE_OVERRIDE = await startFakeSasPay();
    process.env.SASPAY_API_KEY = "sk_test_fake";
    process.env.SASPAY_ENV = "sandbox";
    process.env.SASPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  });

  it("the owner sees the offers in USD and FC; 'Payer maintenant' is offered", async () => {
    const page = await billingPage(ownerH);
    expect(page.enabled).toBe(true);
    expect(page.sandbox).toBe(true);
    const pro = page.offers.find((o) => o.plan === "pro")!;
    expect(pro.monthly).toEqual({ USD: proUsd, CDF: 70_000 });
    // No FC price for Entreprise → only USD.
    expect(page.offers.find((o) => o.plan === "enterprise")?.monthly.CDF).toBeUndefined();
    expect((await getMe(ownerH)).access?.canPayOnline).toBe(true);
  });

  it("the org is in automatic read-only after the grace period (precondition)", async () => {
    await q(`UPDATE subscriptions SET current_period_end = $2, status = 'trialing' WHERE org_id = $1`, [orgId, new Date(Date.now() - 10 * DAY)]);
    await crmOverview(adminH, 30);
    await expect(createCategory(ownerH, { name: "Avant" })).rejects.toMatchObject({ status: 403 });
    // Paying stays possible in read-only — that is the point.
    expect((await billingPage(ownerH)).enabled).toBe(true);
  });

  it("start: amount computed server-side, VANNY pays the fees, return URL, metadata", async () => {
    const r = await startCheckout(ownerH, { plan: "pro", months: 3, currency: "USD", amountMinor: 1 });
    firstId = r.checkoutId;
    expect(r.checkoutUrl).toMatch(/^https:\/\/sandbox-checkout\.saspay\.me\/pay\/cs_/);
    const s = sessions.get(await sessionOf(firstId))!;
    expect(s.body).toMatchObject({
      amount: (Math.round(proUsd * 3) / 100).toFixed(2),
      currency: "USD",
      country: "XC",
      fee_charge_mode: "DEDUCTED",
      customer_email: "alice@shop.cd",
      return_url: `https://app.vanny.test/abonnement?paiement=${firstId}`,
      metadata: { vanny_checkout_id: firstId, vanny_org_id: orgId },
    });
    // Double click → same attempt, no second session.
    const again = await startCheckout(ownerH, { plan: "pro", months: 3, currency: "USD" });
    expect(again.checkoutId).toBe(firstId);
    expect(sessions.size).toBe(1);
  });

  it("while unpaid: state = pending, nothing renewed", async () => {
    const before = await periodEnd(orgId);
    const st = await checkoutState(ownerH, firstId);
    expect(st.checkout.status).toBe("pending");
    expect(st.checkout.checkoutUrl).toMatch(/^https:/);
    expect((await periodEnd(orgId)).getTime()).toBe(before.getTime());
  });

  it("webhook with a bad signature or too old is refused and changes nothing", async () => {
    pay(await sessionOf(firstId));
    const bad = await handleSasPayWebhook(webhook({ event: "transaction.success", data: {} }, { secret: "wrong" }));
    expect(bad.status).toBe(401);
    const old = await handleSasPayWebhook(webhook({ event: "transaction.success", data: {} }, { ageSeconds: 600 }));
    expect(old.status).toBe(401);
    // SasPay's « is this URL online? » check (unsigned): 200, but nothing done.
    const probe = await handleSasPayWebhook(
      new Request("http://localhost/api/webhooks/saspay", { method: "POST", headers: { "content-type": "application/json" }, body: '{"event":"webhook.test"}' }),
    );
    expect(probe).toMatchObject({ status: 200, body: { verified: false, ignored: true, reason: "UNSIGNED" } });
    // Secret not on Vercel yet (webhook being created): 200, nothing done.
    const saved = process.env.SASPAY_WEBHOOK_SECRET;
    delete process.env.SASPAY_WEBHOOK_SECRET;
    const early = await handleSasPayWebhook(webhook({ event: "transaction.success", data: {} }));
    process.env.SASPAY_WEBHOOK_SECRET = saved;
    expect(early).toMatchObject({ status: 200, body: { ignored: true, reason: "NOT_CONFIGURED" } });
    expect(await payments(orgId)).toHaveLength(0);
  });

  it("valid webhook → re-verified with SasPay → +3 months, payment recorded, read-only lifted", async () => {
    const res = await handleSasPayWebhook(webhook({ event: "transaction.success", data: { id: "ignored", amount: "999999" } }));
    expect(res.status).toBe(200);
    const end = await periodEnd(orgId);
    const expected = new Date();
    expected.setMonth(expected.getMonth() + 3);
    expect(Math.abs(end.getTime() - expected.getTime())).toBeLessThan(2 * DAY);
    const p = await payments(orgId);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ method: "saspay", currency: "USD", months: 3, amount_minor: String(proUsd * 3), reference: `REF-tx_${await sessionOf(firstId)}`, operator_id: "system:saspay" });
    const row = (await q(`SELECT * FROM subscription_checkouts WHERE id = $1`, [firstId]))[0];
    expect(row).toMatchObject({ status: "paid", platform_payment_id: p[0].id, net_amount_minor: String(Math.round(proUsd * 3 * 0.97)) });
    await expect(createCategory(ownerH, { name: "Après paiement" })).resolves.toBeTruthy();
    const st = await checkoutState(ownerH, firstId);
    expect(st.checkout.status).toBe("paid");
    expect(st.checkout.checkoutUrl).toBeNull();
  });

  it("replayed webhook / return page polling never renew twice", async () => {
    const end = await periodEnd(orgId);
    await handleSasPayWebhook(webhook({ event: "transaction.success", data: {} }));
    await checkoutState(ownerH, firstId);
    expect(await payments(orgId)).toHaveLength(1);
    expect((await periodEnd(orgId)).getTime()).toBe(end.getTime());
  });

  it("FC payment of the wrong amount → 'review', nothing renewed", async () => {
    const r = await startCheckout(ownerH, { plan: "pro", months: 1, currency: "CDF" });
    const s = sessions.get(await sessionOf(r.checkoutId))!;
    expect(s.body).toMatchObject({ amount: "70000.00", currency: "CDF", country: "CD" });
    const end = await periodEnd(orgId);
    pay(s.id, { amount: "7000.00" });
    const st = await checkoutState(ownerH, r.checkoutId);
    expect(st.checkout.status).toBe("review");
    expect((await q(`SELECT error_code FROM subscription_checkouts WHERE id = $1`, [r.checkoutId]))[0].error_code).toBe("amount_mismatch");
    expect(await payments(orgId)).toHaveLength(1);
    expect((await periodEnd(orgId)).getTime()).toBe(end.getTime());
  });

  it("wrong currency → 'review'", async () => {
    const r = await startCheckout(ownerH, { plan: "pro", months: 6, currency: "USD" });
    pay(await sessionOf(r.checkoutId), { currency: "CDF" });
    expect((await checkoutState(ownerH, r.checkoutId)).checkout.status).toBe("review");
    expect(await payments(orgId)).toHaveLength(1);
  });

  it("the same SasPay transaction can never pay two attempts", async () => {
    const r = await startCheckout(ownerH, { plan: "pro", months: 12, currency: "USD" });
    const s = sessions.get(await sessionOf(r.checkoutId))!;
    pay(s.id, { txId: `tx_${await sessionOf(firstId)}` }); // already used by the first payment
    expect((await checkoutState(ownerH, r.checkoutId)).checkout.status).toBe("review");
    expect(await payments(orgId)).toHaveLength(1);
  });

  it("expired session → 'expired'; FC refused when the plan has no FC price", async () => {
    const r = await startCheckout(ownerH, { plan: "pro", months: 1, currency: "USD" });
    sessions.get(await sessionOf(r.checkoutId))!.status = "EXPIRED";
    expect((await checkoutState(ownerH, r.checkoutId)).checkout.status).toBe("expired");
    await expect(startCheckout(ownerH, { plan: "enterprise", months: 1, currency: "CDF" })).rejects.toMatchObject({ status: 400 });
    await expect(startCheckout(ownerH, { plan: "pro", months: 2, currency: "USD" })).rejects.toThrow(); // only 1/3/6/12
  });

  it("another business cannot see this payment (404), an employee cannot pay (403)", async () => {
    await expect(checkoutState(otherH, firstId)).rejects.toMatchObject({ status: 404 });
    await q(`UPDATE member SET role = 'seller' WHERE organization_id = $1`, [orgId]);
    try {
      await expect(startCheckout(ownerH, { plan: "pro", months: 1, currency: "USD" })).rejects.toMatchObject({ status: 403 });
      await expect(billingPage(ownerH)).rejects.toMatchObject({ status: 403 });
    } finally {
      await q(`UPDATE member SET role = 'owner' WHERE organization_id = $1`, [orgId]);
    }
  });

  it("an org limited by the VANNY team cannot pay online (must contact the team)", async () => {
    await setClientAccess(adminH, orgId, { level: "read_only", reason: "Test sanction", note: "Contactez-nous" });
    await expect(startCheckout(ownerH, { plan: "pro", months: 1, currency: "USD" })).rejects.toMatchObject({ status: 403 });
    expect((await billingPage(ownerH)).unavailable).toBe("org_sanctioned");
    await setClientAccess(adminH, orgId, { level: "active", reason: "Fin du test" });
  });

  it("provider down → clear French error, attempt marked failed", async () => {
    process.env.SASPAY_API_BASE_OVERRIDE = "http://127.0.0.1:9/api/v1";
    try {
      await expect(startCheckout(otherH, { plan: "pro", months: 1, currency: "USD" })).rejects.toMatchObject({ status: 502 });
    } finally {
      process.env.SASPAY_API_BASE_OVERRIDE = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    }
    const rows = await q(`SELECT status FROM subscription_checkouts WHERE status = 'failed'`);
    expect(rows.length).toBeGreaterThan(0);
    expect(requests.every((r) => r.auth === "Bearer sk_test_fake")).toBe(true);
  });
});

describe("Pricing: Solo 1 activité · Duo 2 · Illimité (limits never apply during the trial)", () => {
  const ids: string[] = [];

  it("default catalogue: Solo 5 $, Duo 10 $, Illimité 25 $, 15-day trial on Illimité", async () => {
    const { settings } = await readCrmSettings(getAuthDb());
    expect(settings.plans.pro.amountMinor).toBe(500);
    expect(settings.plans.duo.amountMinor).toBe(1000);
    expect(settings.plans.enterprise.amountMinor).toBe(2500);
    const page = await billingPage(ownerH);
    expect(page.offers.map((o) => [o.plan, o.label, o.monthly.USD])).toEqual([
      ["pro", "Solo", 500],
      ["duo", "Duo", 1000],
      ["enterprise", "Illimité", 2500],
    ]);
  });

  it("during the trial: as many activities as wanted", async () => {
    await q(`UPDATE subscriptions SET status = 'trialing', current_period_end = now() + interval '10 days' WHERE org_id = $1`, [orgId]);
    await crmOverview(adminH, 30);
    for (const [sector, name] of [["clothing", "Boutique"], ["bar_restaurant", "Bar"], ["pharmacy", "Pharmacie"]] as const) {
      ids.push((await createActivity(ownerH, { sector, name, withDefaultCategories: false })).id);
    }
    const page = await billingPage(ownerH);
    expect(page.activityCount).toBe(3);
    // 3 activities → Solo and Duo too small, Illimité suggested.
    expect(page.offers.filter((o) => o.tooSmall).map((o) => o.plan)).toEqual(["pro", "duo"]);
    expect(page.suggestedPlan).toBe("enterprise");
    await expect(startCheckout(ownerH, { plan: "duo", months: 1, currency: "USD" })).rejects.toMatchObject({ status: 400, code: "PLAN_TOO_SMALL" });
  });

  it("on Solo (paid): a 2nd active activity is refused with a clear message", async () => {
    await updateActivity(ownerH, ids[1]!, { isActive: false });
    await updateActivity(ownerH, ids[2]!, { isActive: false });
    await q(`UPDATE subscriptions SET status = 'active', plan = 'pro' WHERE org_id = $1`, [orgId]);
    const err = await createActivity(ownerH, { sector: "salon", name: "Salon" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 403, code: "PLAN_ACTIVITY_LIMIT" });
    expect((err as Error).message).toMatch(/formule Solo permet 1 activité.*formule Duo \(10 \$\/mois\)/);
    // Switching a deactivated one back on is the same as adding one.
    await expect(updateActivity(ownerH, ids[1]!, { isActive: true })).rejects.toMatchObject({ code: "PLAN_ACTIVITY_LIMIT" });
    // Renaming / deactivating stays possible.
    await expect(updateActivity(ownerH, ids[0]!, { name: "Ma boutique" })).resolves.toBeTruthy();
    const page = await billingPage(ownerH);
    expect(page.suggestedPlan).toBe("pro");
    expect(page.offers.find((o) => o.plan === "pro")).toMatchObject({ current: true, tooSmall: false });
  });

  it("on Duo: 2 activities OK, the 3rd refused (Illimité suggested); Illimité: no limit", async () => {
    await q(`UPDATE subscriptions SET plan = 'duo' WHERE org_id = $1`, [orgId]);
    await expect(updateActivity(ownerH, ids[1]!, { isActive: true })).resolves.toBeTruthy();
    const err = await updateActivity(ownerH, ids[2]!, { isActive: true }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/formule Duo permet 2 activités.*formule Illimité \(25 \$\/mois\)/);
    await q(`UPDATE subscriptions SET plan = 'enterprise' WHERE org_id = $1`, [orgId]);
    await expect(updateActivity(ownerH, ids[2]!, { isActive: true })).resolves.toBeTruthy();
    await expect(createActivity(ownerH, { sector: "salon", name: "Salon" })).resolves.toBeTruthy();
  });

  it("limitMessage suggests the plan that really fits", async () => {
    const { settings } = await readCrmSettings(getAuthDb());
    expect(limitMessage("Solo", 1, settings, 3)).toMatch(/formule Illimité/);
    expect(limitMessage("Solo", 1, settings, 2)).toMatch(/formule Duo/);
  });

  it("a brand-new business gets its 15-day trial as soon as it opens the app", async () => {
    const h = await signup("Chantal", "chantal@shop.cd");
    const org = (await runOnboarding(h, { name: "Boutique C", slug: "shop-c", sector: "boutique", baseCurrency: "USD", firstBranchName: "Centre" })).orgId;
    const me = await getMe(h);
    const [sub] = await q(`SELECT plan, status, current_period_end, current_period_start FROM subscriptions WHERE org_id = $1`, [org]);
    expect(sub).toMatchObject({ plan: "enterprise", status: "trialing" });
    const days = (new Date(sub.current_period_end).getTime() - new Date(sub.current_period_start).getTime()) / DAY;
    expect(days).toBe(15);
    const [o] = await q(`SELECT billing_lock_at FROM organizations WHERE id = $1`, [org]);
    expect(o.billing_lock_at).not.toBeNull(); // read-only date known from day one
    expect(me.access?.supportPhone).toBe("+243 970 000 000");
  });
});
