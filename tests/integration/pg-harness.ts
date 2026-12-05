import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Pool, type PoolClient } from "pg";

/**
 * Integration test harness — a REAL PostgreSQL instance.
 *
 * Why: RLS, foreign keys and partial unique indexes only have meaning when a
 * real database enforces them. A mocked pool would prove the test passes,
 * not that the security works.
 *
 * Roles (mirrors production topology, ADR-0001):
 *   postgres   — owns the schema (runs migrations). Bypasses RLS. Admin only.
 *   tenant_app — the role the application connects as. Not owner, not superuser:
 *                RLS is enforced on its connections.
 */

/**
 * Each suite gets its own server (port + data dir) so suites can run in
 * parallel. `startPostgres("isolation")` and `startPostgres("auth")` never
 * touch the same files.
 */
export type SuiteName =
  | "isolation"
  | "auth"
  | "approvals"
  | "context"
  | "phone"
  | "scratch"
  | "reconnect"
  | "vault"
  | "pos-reports"
  | "customer-access"
  | "images"
  | "org-gate"
  | "crm"
  | "access"
  | "catalog"
  | "team"
  | "branches"
  | "saspay";

const PORTS: Record<string, number> = {
  isolation: 55433,
  auth: 55434,
  approvals: 55435,
  context: 55436,
  phone: 55437,
  scratch: 55438,
  reconnect: 55439,
  vault: 55440,
  "pos-reports": 55441,
  "customer-access": 55442,
  images: 55443,
  "org-gate": 55444,
  crm: 55445,
  access: 55446,
  catalog: 55447,
  team: 55448,
  branches: 55449,
  saspay: 55450,
};
const DATA_DIRS: Record<string, string> = {
  isolation: "/tmp/vanny-pg-integration",
  auth: "/tmp/vanny-pg-auth",
  approvals: "/tmp/vanny-pg-approvals",
  context: "/tmp/vanny-pg-context",
  phone: "/tmp/vanny-pg-phone",
  scratch: "/tmp/vanny-pg-scratch",
  reconnect: "/tmp/vanny-pg-reconnect",
  vault: "/tmp/vanny-pg-vault",
  "pos-reports": "/tmp/vanny-pg-pos-reports",
  "customer-access": "/tmp/vanny-pg-customer-access",
  images: "/tmp/vanny-pg-images",
  "org-gate": "/tmp/vanny-pg-org-gate",
  crm: "/tmp/vanny-pg-crm",
  access: "/tmp/vanny-pg-access",
  catalog: "/tmp/vanny-pg-catalog",
  team: "/tmp/vanny-pg-team",
  branches: "/tmp/vanny-pg-branches",
  saspay: "/tmp/vanny-pg-saspay",
};

export interface HarnessUrls {
  ADMIN_URL: string;
  APP_URL: string;
  AUTH_URL: string;
}

export function urlsFor(suite: SuiteName): HarnessUrls {
  const port = PORTS[suite];
  return {
    ADMIN_URL: `postgres://postgres:postgres@127.0.0.1:${port}/vanny_integ`,
    APP_URL: `postgres://tenant_app:tenant_app_pw@127.0.0.1:${port}/vanny_integ`,
    AUTH_URL: `postgres://auth_app:auth_app_pw@127.0.0.1:${port}/vanny_integ`,
  };
}

// Backwards-compatible exports for the isolation suite.
export const PG_PORT = PORTS.isolation;
export const { ADMIN_URL, APP_URL } = urlsFor("isolation");

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/db/migrations",
);

let instance: InstanceType<typeof EmbeddedPostgres> | undefined;

export async function startPostgres(suite: SuiteName = "isolation"): Promise<Pool> {
  const { ADMIN_URL: adminUrl } = urlsFor(suite);
  const pg = new EmbeddedPostgres({
    databaseDir: DATA_DIRS[suite]!,
    port: PORTS[suite]!,
    user: "postgres",
    password: "postgres",
    persistent: false, // deletes the data dir on stop — tests must be repeatable
    initdbFlags: ["--auth=trust", "--no-locale"],
  });
  instance = pg;
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("vanny_integ");

  const admin = new Pool({ connectionString: adminUrl, max: 4 });
  // Server shutdown in stopPostgres() sends FATAL 57P01 ("terminating
  // connection due to administrator command") to clients that are still
  // closing. Without a listener, pg re-emits it as an unhandled 'error' and
  // Vitest fails the whole run although every test passed (flaky CI on main).
  // Some suites added this per-file; doing it here covers all of them.
  admin.on("error", () => {});

  // 1. Apply the real generated migrations, as the schema owner.
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const raw = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
    const statements = raw
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await admin.query(stmt);
    }
  }

  // 2. Create the application role: deliberately NOT the table owner,
  //    so every tenant table's RLS policy applies to its connections.
  await admin.query(
    `CREATE ROLE tenant_app LOGIN
       PASSWORD 'tenant_app_pw'
       NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
  );
  await admin.query(`GRANT USAGE ON SCHEMA public TO tenant_app`);
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO tenant_app`,
  );
  await admin.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO tenant_app`,
  );

  // Better Auth needs to operate across organization metadata without an
  // app.org_id transaction context. Mirror the proposed production boundary:
  // this role is not an owner, has no superuser powers, and receives no grants
  // on customer/financial/inventory business tables. RLS bypass is confined to
  // this identity/control-plane credential, never the tenant query role.
  await admin.query(
    `CREATE ROLE auth_app LOGIN
       PASSWORD 'auth_app_pw'
       NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS`,
  );
  await admin.query(`GRANT USAGE ON SCHEMA public TO auth_app`);
  await admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
       "user", "session", "account", "verification", organizations, member,
       invitation, branches, branch_access
     TO auth_app`,
  );
  await admin.query(
    `GRANT SELECT, INSERT ON TABLE
       manual_approvals, operator_token_issuances, operator_token_revocations,
       billing_events, platform_access_log
     TO auth_app`,
  );
  await admin.query(`GRANT SELECT, INSERT, UPDATE ON TABLE subscriptions TO auth_app`);
  // Migration 0020 (SaaS CRM). Mirrors what the migration's DO block grants
  // in production (roles exist only after migrations here).
  await admin.query(`GRANT SELECT, INSERT ON TABLE platform_payments TO auth_app`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE ON TABLE platform_client_notes TO auth_app`);
  await admin.query(`GRANT SELECT ON TABLE products TO auth_app`);
  // Migration 0021 (CRM access control + settings).
  await admin.query(`GRANT SELECT, INSERT, UPDATE ON TABLE platform_settings TO auth_app`);
  // Migration 0026 (online subscription payment, SasPay).
  await admin.query(`GRANT SELECT, INSERT, UPDATE ON TABLE subscription_checkouts TO auth_app`);

  // Production parity (Neon role vanny_tenant_app, diagnostic 2026-12-05):
  // the tenant role has NO access to identity / control-plane tables. Any
  // tenant-path code reading them must fail here, not only in production.
  await admin.query(
    `REVOKE ALL ON TABLE
       "user", "session", "account", "verification", manual_approvals,
       operator_token_issuances, operator_token_revocations, billing_events,
       subscriptions, platform_access_log, platform_client_notes,
       platform_payments, platform_settings, subscription_checkouts
     FROM tenant_app`,
  );

  return admin;
}

export async function stopPostgres(admin: Pool): Promise<void> {
  await admin.end();
  await instance?.stop();
  instance = undefined;
}

/** Seed helpers run as the OWNER (RLS-bypassing) — like provisioning. */
export const seed = {
  async org(client: PoolClient, id: string, name: string, sector: string) {
    await client.query(
      `INSERT INTO organizations (id, name, slug, business_sector)
       VALUES ($1, $2, $3, $4)`,
      [id, name, name.toLowerCase().replace(/\s+/g, "-"), sector],
    );
  },
  async branch(client: PoolClient, id: string, orgId: string, name: string) {
    await client.query(
      `INSERT INTO branches (id, org_id, name) VALUES ($1, $2, $3)`,
      [id, orgId, name],
    );
  },
  async register(
    client: PoolClient,
    id: string,
    orgId: string,
    branchId: string,
    code: string,
  ) {
    await client.query(
      `INSERT INTO cash_registers (id, org_id, branch_id, name, code)
       VALUES ($1, $2, $3, $4, $4)`,
      [id, orgId, branchId, code],
    );
  },
  async product(client: PoolClient, id: string, orgId: string, name: string) {
    await client.query(
      `INSERT INTO products (id, org_id, name, sku) VALUES ($1, $2, $3, $4)`,
      [id, orgId, name, `SKU-${name}`],
    );
  },
  async price(
    client: PoolClient,
    productId: string,
    orgId: string,
    currency: "USD" | "CDF",
    amount: number,
  ) {
    await client.query(
      `INSERT INTO product_prices (product_id, org_id, currency, amount_minor)
       VALUES ($1, $2, $3, $4)`,
      [productId, orgId, currency, amount],
    );
  },
};
