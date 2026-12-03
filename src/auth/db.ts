import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import * as schema from "../db/schema";

/**
 * Database connection for Better Auth — see ADR-0012.
 *
 * Better Auth needs a dedicated auth-runtime database identity because it
 * performs organization/membership operations across tenants. It must not use
 * the schema owner or migration credential. Provision the auth role separately
 * with only the identity/organization/platform metadata grants the application
 * needs; it must not have grants on customer, sales, receivable, cash, stock,
 * or other business ledgers. Because Better Auth performs some unscoped
 * organization queries, a narrowly scoped auth principal may need BYPASSRLS;
 * it must still be a non-owner/non-superuser and the runtime guard below
 * rejects any access to the protected business tables.
 *
 *   AUTH_DATABASE_URL  → dedicated auth-runtime role (not the migration owner)
 *   DATABASE_URL       → dedicated tenant-runtime role (NOBYPASSRLS, RLS)
 *   DIRECT_URL         → migration-only credential, never used by this module
 *
 * There is deliberately no fallback to DATABASE_URL: a missing split-role
 * configuration must fail closed instead of silently using a broader role.
 */
export type AuthDb = NodePgDatabase<typeof schema>;

let pool: Pool | undefined;
let db: AuthDb | undefined;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.length === 0) {
    throw new Error(
      `Missing required environment variable: ${name}. ` +
        "Copy .env.example to .env.local and fill it in.",
    );
  }
  return value;
}

/**
 * Better Auth has legitimate cross-tenant access to identity/org metadata, but
 * must not become a back door to customer or financial ledgers. PostgreSQL's
 * Pool `verify` hook runs this before every newly-created backend is handed to
 * callers. This does not replace a dedicated login and narrow GRANTs.
 */
function verifyAuthRuntimeRole(client: PoolClient, done: (error?: Error) => void): void {
  void client
    .query<{
      session_role: string;
      current_role: string;
      can_login: boolean;
      is_superuser: boolean;
      owns_public_table: boolean;
      has_superuser_membership: boolean;
      can_truncate_public_table: boolean;
      can_trigger_public_table: boolean;
      has_sensitive_table_access: boolean;
      has_product_write_access: boolean;
    }>(`
      SELECT
        session_user::text AS session_role,
        current_user::text AS current_role,
        role.rolcanlogin AS can_login,
        role.rolsuper AS is_superuser,
        EXISTS (
          SELECT 1 FROM pg_class AS relation
          JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
          WHERE namespace.nspname = 'public'
            AND relation.relkind IN ('r','p')
            AND (relation.relowner = role.oid OR pg_has_role(role.oid, relation.relowner, 'MEMBER'))
        ) AS owns_public_table,
        EXISTS (
          SELECT 1 FROM pg_roles AS privileged
          WHERE privileged.rolsuper
            AND (privileged.oid = role.oid OR pg_has_role(role.oid, privileged.oid, 'MEMBER'))
        ) AS has_superuser_membership,
        EXISTS (
          SELECT 1 FROM pg_class AS relation
          JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
          WHERE namespace.nspname = 'public' AND relation.relkind IN ('r','p')
            AND has_table_privilege(role.rolname, relation.oid, 'TRUNCATE')
        ) AS can_truncate_public_table,
        EXISTS (
          SELECT 1 FROM pg_class AS relation
          JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
          WHERE namespace.nspname = 'public' AND relation.relkind IN ('r','p')
            AND has_table_privilege(role.rolname, relation.oid, 'TRIGGER')
        ) AS can_trigger_public_table,
        EXISTS (
          SELECT 1 FROM pg_class AS relation
          JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
          WHERE namespace.nspname = 'public'
            AND relation.relkind IN ('r','p')
            AND relation.relname = ANY(ARRAY[
              'customers','sales','sales_items','receivable_payments',
              'cash_registers','cash_sessions','stock_movements','expenses',
              'suppliers','devices','activity_log','vault_entries',
              'vault_obligations','categories','product_prices',
              'product_variants','promotions'
            ])
            AND (
              has_table_privilege(role.rolname, relation.oid, 'SELECT') OR
              has_table_privilege(role.rolname, relation.oid, 'INSERT') OR
              has_table_privilege(role.rolname, relation.oid, 'UPDATE') OR
              has_table_privilege(role.rolname, relation.oid, 'DELETE') OR
              has_table_privilege(role.rolname, relation.oid, 'REFERENCES')
            )
        ) AS has_sensitive_table_access,
        EXISTS (
          SELECT 1 FROM pg_class AS relation
          JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
          WHERE namespace.nspname = 'public'
            AND relation.relkind IN ('r','p')
            AND relation.relname = 'products'
            AND (
              has_table_privilege(role.rolname, relation.oid, 'INSERT') OR
              has_table_privilege(role.rolname, relation.oid, 'UPDATE') OR
              has_table_privilege(role.rolname, relation.oid, 'DELETE') OR
              has_table_privilege(role.rolname, relation.oid, 'REFERENCES')
            )
        ) AS has_product_write_access
      FROM pg_roles AS role
      WHERE role.rolname = current_user
    `)
    .then(({ rows }) => {
      const role = rows[0];
      if (
        !role ||
        role.session_role !== role.current_role ||
        !role.can_login ||
        role.is_superuser ||
        role.owns_public_table ||
        role.has_superuser_membership ||
        role.can_truncate_public_table ||
        role.can_trigger_public_table ||
        role.has_sensitive_table_access ||
        role.has_product_write_access
      ) {
        done(
          new Error(
            "Unsafe AUTH_DATABASE_URL role configuration. Use a dedicated non-owner, non-superuser auth role without business-ledger grants or TRUNCATE/TRIGGER privileges.",
          ),
        );
        return;
      }
      done();
    })
    .catch(() => {
      done(new Error("Could not verify AUTH_DATABASE_URL role safety; refusing the connection."));
    });
}

export function getAuthDb(): AuthDb {
  if (!db) {
    const connectionString = requireEnv("AUTH_DATABASE_URL");
    pool = new Pool({
      connectionString,
      max: Number(process.env.AUTH_POOL_MAX ?? 5),
      connectionTimeoutMillis: 10_000,
      verify: verifyAuthRuntimeRole,
    });
    // A pg Pool emits "error" for IDLE clients (e.g. a server shutdown notice,
    // PG 57P01) rather than for query failures (those reject as Promises).
    // Without a listener this becomes an unhandled error; swallow it.
    pool.on("error", () => {});
    db = drizzle(pool, { schema }) as AuthDb;
  }
  return db;
}

/** For scripts and tests that need a clean shutdown. */
export async function closeAuthDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
  db = undefined;
}
