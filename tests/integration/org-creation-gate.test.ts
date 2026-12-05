import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { acceptInvitation, createBranch, inviteMember } from "../../src/server/members";
import { listCategories, createCategory } from "../../src/server/catalog";
import { getMe } from "../../src/server/me";
import { setMemberStatus } from "../../src/server/team";
import { signupApprovalRequired } from "../../src/server/signup-policy";
import { operatorApplyApproval, signUpByPhone } from "../../src/server/phone-auth";
import { takeCapturedMails } from "../../src/server/email";

/**
 * Audit F1 — organization creation must require email VERIFIED or MANUALLY
 * APPROVED on EVERY path, including the raw Better Auth endpoint
 * `POST /api/auth/organization/create` (exercised here through the real HTTP
 * handler, cookie + Origin, exactly like a browser).
 *
 * Legitimate journeys must keep working: verified email → onboarding; phone
 * sign-up → operator approval → onboarding; verified users keep the raw
 * endpoint (multi-activity, organizationLimit unchanged). Revocation applies
 * immediately to new creations.
 */

const TEST_SECRET = "orggate-integration-secret-not-for-prod-0123456789ab";
const OPERATOR_EMAIL = "vanny-operator@vanny.test";
const ORIGIN = "http://localhost:3000";
let admin: Pool;

async function emailSignup(name: string, email: string) {
  const res = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  return { headers: new Headers({ cookie }), cookie };
}

async function phoneSignup(name: string, phone: string) {
  const res = await signUpByPhone({ name, phone, password: "S3cure!pass" });
  const cookie = res.headers.getSetCookie()[0]?.split(";")[0];
  if (!cookie) throw new Error("phone signup did not set a session cookie");
  return { headers: new Headers({ cookie }), cookie };
}

async function verifyEmail(email: string) {
  const mail = takeCapturedMails().filter((m) => m.to === email).pop();
  if (!mail?.token) throw new Error(`no verification mail for ${email}`);
  await getAuth().api.verifyEmail({ query: { token: mail.token } });
}

/** The raw endpoint, through the real Better Auth HTTP handler. */
async function rawCreateOrg(cookie: string, slug: string) {
  return getAuth().handler(
    new Request(`${ORIGIN}/api/auth/organization/create`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ name: `Org ${slug}`, slug, businessSector: "boutique", baseCurrency: "USD" }),
    }),
  );
}

async function orgCountBySlug(slug: string): Promise<number> {
  const r = await admin.query(`SELECT count(*)::int AS n FROM organizations WHERE slug = $1`, [slug]);
  return r.rows[0].n;
}

const onboardingBody = (slug: string) => ({
  name: `Boutique ${slug}`,
  slug,
  sector: "boutique",
  baseCurrency: "USD",
  firstBranchName: "Centre",
});

const { APP_URL, AUTH_URL } = urlsFor("org-gate");

beforeAll(async () => {
  admin = await startPostgres("org-gate");
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = ORIGIN;
  process.env.MAIL_TRANSPORT = "capture";
  process.env.SIGNUP_REQUIRES_APPROVAL = "true"; // strict policy under test (signup-policy.ts)
  process.env.PLATFORM_OPERATOR_EMAILS = OPERATOR_EMAIL;
  void getAuth();
}, 180_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

describe("audit F1 — organization creation gate", () => {
  let phone: Awaited<ReturnType<typeof phoneSignup>>;
  let operator: Awaited<ReturnType<typeof emailSignup>>;

  it("UNAPPROVED phone account: raw HTTP endpoint → 403, nothing created", async () => {
    phone = await phoneSignup("Attaquant", "0970000001");
    const res = await rawCreateOrg(phone.cookie, "pirate-phone");
    expect(res.status).toBe(403);
    expect(await orgCountBySlug("pirate-phone")).toBe(0);
  });

  it("UNAPPROVED phone account: server API call refused too", async () => {
    await expect(
      getAuth().api.createOrganization({
        headers: phone.headers,
        body: { name: "Pirate", slug: "pirate-api", businessSector: "boutique", baseCurrency: "USD" },
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await orgCountBySlug("pirate-api")).toBe(0);
  });

  it("UNVERIFIED email account: raw HTTP endpoint → 403, nothing created", async () => {
    const u = await emailSignup("Jean Non Vérifié", "jean-unverified@example.cd");
    const res = await rawCreateOrg(u.cookie, "pirate-email");
    expect(res.status).toBe(403);
    expect(await orgCountBySlug("pirate-email")).toBe(0);
  });

  it("onboarding is still refused for unapproved accounts (unchanged)", async () => {
    await expect(runOnboarding(phone.headers, onboardingBody("phone-early"))).rejects.toMatchObject({
      status: 403,
      code: "VERIFICATION_REQUIRED",
    });
  });

  it("VERIFIED email: onboarding works end-to-end (unchanged journey)", async () => {
    const owner = await emailSignup("Alice Vérifiée", "alice-verified@example.cd");
    await verifyEmail("alice-verified@example.cd");
    const { orgId, branchId } = await runOnboarding(owner.headers, onboardingBody("alice-shop"));
    expect(orgId).toBeTruthy();
    expect(branchId).toBeTruthy();
    // Owner can operate.
    await expect(createBranch(owner.headers, { name: "Annexe" })).resolves.toMatchObject({
      branchId: expect.any(String),
    });
    // Raw endpoint still allowed for a verified user (multi-activity unchanged).
    const res = await rawCreateOrg(owner.cookie, "alice-second");
    expect(res.status).toBe(200);
    expect(await orgCountBySlug("alice-second")).toBe(1);
  });

  it("phone account APPROVED by the operator: onboarding works (unchanged journey)", async () => {
    operator = await emailSignup("Vanny Operator", OPERATOR_EMAIL);
    await operatorApplyApproval(operator.headers, {
      phone: "0970000001",
      action: "approve",
      reason: "Identité confirmée par appel WhatsApp",
    });
    const { orgId } = await runOnboarding(phone.headers, onboardingBody("phone-shop"));
    expect(orgId).toBeTruthy();
  });

  it("REVOKED approval: a new organization can no longer be created (applies immediately)", async () => {
    await operatorApplyApproval(operator.headers, {
      phone: "0970000001",
      action: "revoke",
      reason: "Fraude signalée",
    });
    const res = await rawCreateOrg(phone.cookie, "phone-after-revoke");
    expect(res.status).toBe(403);
    expect(await orgCountBySlug("phone-after-revoke")).toBe(0);
  });
});

describe("OPEN sign-up policy (default): nobody waits for an email that never comes", () => {
  beforeAll(() => {
    delete process.env.SIGNUP_REQUIRES_APPROVAL;
  });
  afterAll(() => {
    process.env.SIGNUP_REQUIRES_APPROVAL = "true";
  });

  it("default = open; only SIGNUP_REQUIRES_APPROVAL=true turns the strict rule back on", () => {
    expect(signupApprovalRequired({})).toBe(false);
    expect(signupApprovalRequired({ SIGNUP_REQUIRES_APPROVAL: "TRUE" })).toBe(true);
    expect(signupApprovalRequired({ SIGNUP_REQUIRES_APPROVAL: "false" })).toBe(false);
  });

  let ownerH: Headers;
  let orgId: string;

  it("an UNVERIFIED email customer creates their business right away", async () => {
    const u = await emailSignup("Diel Client", "diel-open@example.cd");
    ownerH = u.headers;
    expect((await getMe(u.headers)).user).toMatchObject({ emailVerified: false, cleared: true });
    orgId = (await runOnboarding(u.headers, onboardingBody("diel-shop"))).orgId;
    expect(orgId).toBeTruthy();
    await expect(createCategory(u.headers, { name: "Pagnes" })).resolves.toBeTruthy();
  });

  it("a WhatsApp customer (never approved) creates their business right away", async () => {
    const p = await phoneSignup("Mama Phone", "0970000077");
    await expect(runOnboarding(p.headers, onboardingBody("mama-shop"))).resolves.toMatchObject({ orgId: expect.any(String) });
  });

  it("an employee invited by the owner works right away — no email, no operator", async () => {
    const inv = await inviteMember(ownerH, { email: "vendeur-open@example.cd", role: "seller" });
    const emp = await emailSignup("Vendeur Ouvert", "vendeur-open@example.cd");
    await acceptInvitation(emp.headers, { invitationId: inv.invitationId });
    expect((await getMe(emp.headers)).organization?.id).toBe(orgId);
    await expect(listCategories(emp.headers)).resolves.toBeTruthy();
    // The owner keeps control: a suspended employee is blocked at once.
    const m = await admin.query(`SELECT m.id FROM member m JOIN "user" u ON u.id = m.user_id WHERE u.email = 'vendeur-open@example.cd'`);
    await setMemberStatus(ownerH, { memberId: m.rows[0].id, status: "suspended", reason: "Test" });
    await expect(listCategories(emp.headers)).rejects.toBeTruthy();
  });

  it("isolation unchanged: a stranger still cannot accept someone else's invitation", async () => {
    const inv = await inviteMember(ownerH, { email: "reserved@example.cd", role: "seller" });
    const stranger = await emailSignup("Intrus", "intrus-open@example.cd");
    await expect(acceptInvitation(stranger.headers, { invitationId: inv.invitationId })).rejects.toBeTruthy();
  });
});

