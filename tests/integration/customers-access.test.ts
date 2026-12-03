import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { GET } from "../../src/app/api/customers/route";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { inviteMember, createBranch, grantBranchAccess, acceptInvitation } from "../../src/server/members";
import { saveCustomer } from "../../src/server/sales";
import { takeCapturedMails } from "../../src/server/email";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";

const TEST_SECRET = "customer-access-integration-secret-not-production-0123456789";
const { APP_URL, AUTH_URL } = urlsFor("customer-access");

type Identity = { user: { id: string; email: string }; headers: Headers };
let admin: Pool;
let ownerA: Identity;
let ownerB: Identity;
let sellerA: Identity;
let sellerB: Identity;
let stockManager: Identity;
let operator: Identity;
let platformAdmin: Identity;
let orgA: string;
let orgB: string;
let branchA: string;
let branchA2: string;
let branchB: string;

async function signup(name: string, email: string): Promise<Identity> {
  const response = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const { user } = (await response.json()) as { user: { id: string; email: string } };
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not issue a session cookie");
  return { user, headers: new Headers({ cookie }) };
}

async function verifyEmail(email: string): Promise<void> {
  const mails = takeCapturedMails().filter((mail) => mail.to === email);
  const token = mails.at(-1)?.token;
  if (!token) throw new Error(`verification mail not captured for ${email}`);
  const result = (await getAuth().api.verifyEmail({ query: { token } })) as { status: boolean };
  expect(result.status).toBe(true);
}

async function invite(
  owner: Identity,
  email: string,
  role: "seller" | "stock_manager",
  branchIds: string[],
): Promise<Identity> {
  const invited = await inviteMember(owner.headers, { email, role, branchIds });
  const member = await signup(`${role} ${email}`, email);
  await verifyEmail(email);
  await acceptInvitation(member.headers, { invitationId: invited.invitationId });
  return member;
}

async function getCustomers(headers?: Headers, params = ""): Promise<Response> {
  const query = params ? `?${params}` : "";
  const init: RequestInit = {};
  if (headers) init.headers = headers;
  return GET(new Request(`http://localhost/api/customers${query}`, init));
}

beforeAll(async () => {
  admin = await startPostgres("customer-access");
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MAIL_TRANSPORT = "capture";
  process.env.PLATFORM_OPERATOR_EMAILS = "operator.phase31@example.test";
  process.env.PLATFORM_ADMIN_EMAILS = "platform.phase31@example.test";
  void getAuth();

  ownerA = await signup("Owner A", "owner-a.phase31@example.test");
  await verifyEmail(ownerA.user.email);
  const onboardingA = await runOnboarding(ownerA.headers, {
    name: "Company Alpha",
    slug: "company-alpha-phase31",
    sector: "boutique",
    baseCurrency: "USD",
    firstBranchName: "Alpha Main",
  });
  orgA = onboardingA.orgId;
  branchA = onboardingA.branchId;
  branchA2 = (await createBranch(ownerA.headers, { name: "Alpha Restricted" })).branchId;
  await grantBranchAccess(ownerA.headers, { branchId: branchA2, userId: ownerA.user.id });

  ownerB = await signup("Owner B", "owner-b.phase31@example.test");
  await verifyEmail(ownerB.user.email);
  const onboardingB = await runOnboarding(ownerB.headers, {
    name: "Company Beta",
    slug: "company-beta-phase31",
    sector: "bar",
    baseCurrency: "CDF",
    firstBranchName: "Beta Main",
  });
  orgB = onboardingB.orgId;
  branchB = onboardingB.branchId;

  sellerA = await invite(ownerA, "seller-a.phase31@example.test", "seller", [branchA]);
  sellerB = await invite(ownerB, "seller-b.phase31@example.test", "seller", [branchB]);
  stockManager = await invite(ownerA, "stock.phase31@example.test", "stock_manager", [branchA]);
  operator = await signup("Operator", "operator.phase31@example.test");
  await verifyEmail(operator.user.email);
  platformAdmin = await signup("Platform Admin", "platform.phase31@example.test");
  await verifyEmail(platformAdmin.user.email);

  await saveCustomer(ownerA.headers, { branchId: branchA, name: "Alpha visible" });
  await saveCustomer(ownerA.headers, { branchId: branchA2, name: "Alpha restricted branch" });
  await saveCustomer(ownerB.headers, { branchId: branchB, name: "Beta confidential client" });
}, 240_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

describe("GET /api/customers — authorization et cloisonnement", () => {
  it("les rôles DB d'exécution restent séparés et l'auth n'a aucun grant sur les registres clients/ventes", async () => {
    const { rows } = await admin.query(`
      SELECT
        auth.rolcanlogin AS auth_login,
        auth.rolsuper AS auth_super,
        auth.rolbypassrls AS auth_bypass_rls,
        EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = auth.oid AND c.relrowsecurity) AS auth_owns_tenant_table,
        has_table_privilege('auth_app', 'customers', 'SELECT') AS auth_can_read_customers,
        has_table_privilege('auth_app', 'sales', 'SELECT') AS auth_can_read_sales,
        has_table_privilege('auth_app', 'products', 'SELECT') AS auth_can_read_product_metadata,
        tenant.rolsuper AS tenant_super,
        tenant.rolbypassrls AS tenant_bypass_rls,
        EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = tenant.oid AND c.relrowsecurity) AS tenant_owns_rls_table
      FROM pg_roles auth CROSS JOIN pg_roles tenant
      WHERE auth.rolname = 'auth_app' AND tenant.rolname = 'tenant_app'
    `);
    expect(rows[0]).toMatchObject({
      auth_login: true,
      auth_super: false,
      auth_bypass_rls: true,
      auth_owns_tenant_table: false,
      auth_can_read_customers: false,
      auth_can_read_sales: false,
      auth_can_read_product_metadata: true,
      tenant_super: false,
      tenant_bypass_rls: false,
      tenant_owns_rls_table: false,
    });
  });

  it("Owner lit les clients de son entreprise; les paramètres tenant falsifiés sont ignorés", async () => {
    const response = await getCustomers(ownerA.headers, `tenantId=${orgB}&organizationId=${orgB}`);
    expect(response.status).toBe(200);
    const rows = (await response.json()) as Array<{ name: string }>;
    expect(rows.map((row) => row.name)).toEqual(["Alpha restricted branch", "Alpha visible"]);
    expect(rows.some((row) => row.name.includes("Beta"))).toBe(false);
  });

  it("Seller ne voit que les clients des succursales qui lui sont accordées", async () => {
    const response = await getCustomers(sellerA.headers);
    expect(response.status).toBe(200);
    const rows = (await response.json()) as Array<{ name: string }>;
    expect(rows.map((row) => row.name)).toEqual(["Alpha visible"]);
    expect(rows.some((row) => row.name.includes("restricted branch"))).toBe(false);
  });

  it("un Seller d'une autre entreprise ne peut pas viser un tenant ou une succursale étrangère", async () => {
    const response = await getCustomers(
      sellerB.headers,
      `tenantId=${orgA}&branchId=${branchA}`,
    );
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).not.toContain("Alpha visible");
  });

  it("rejette un appel non authentifié", async () => {
    const response = await getCustomers();
    expect(response.status).toBe(401);
  });

  it("rejette un membre sans customers.view sans lui attribuer de permission", async () => {
    const response = await getCustomers(stockManager.headers);
    expect(response.status).toBe(403);
  });

  it("rejette les branchId malformés et les succursales hors portée", async () => {
    const malformed = await getCustomers(sellerA.headers, "branchId=not-a-uuid");
    expect(malformed.status).toBe(400);
    const foreign = await getCustomers(sellerA.headers, `branchId=${branchA2}`);
    expect(foreign.status).toBe(403);
  });

  it("Operator sans siège d'entreprise n'accède pas aux clients par tenantId", async () => {
    const response = await getCustomers(operator.headers, `tenantId=${orgA}`);
    expect(response.status).toBe(404);
  });

  it("Platform Admin sans siège business reste exclu de l'API métier clients", async () => {
    const response = await getCustomers(platformAdmin.headers, `tenantId=${orgA}`);
    expect(response.status).toBe(404);
  });
});
