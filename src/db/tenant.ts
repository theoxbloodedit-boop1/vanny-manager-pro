import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import * as schema from "./schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

/**
 * Tenant-scoped data access — the ONLY sanctioned way feature code reaches
 * tenant tables (ADR-0001).
 *
 * Mechanism
 * ---------
 * 1. Every call runs inside a single transaction on one pooled client.
 * 2. `set_config('app.org_id', $1, true)` is TRANSACTION-LOCAL: the third
 *    argument (true) makes PostgreSQL revert the setting at COMMIT or
 *    ROLLBACK, on that connection. With `false` the setting would be
 *    SESSION-level and persist on the recycled pooled client — a query that
 *    forgot to scope itself could then read a STALE tenant's rows. `true` is
 *    what keeps this safe under PgBouncer / Neon pooled connections.
 *    Proven by tests/integration/tenant-context.test.ts (reused client,
 *    COMMIT and ROLLBACK paths).
 *
 *    NOTE (PG19, ADR-0014 §13): PostgreSQL 19 restores a transaction-local
 *    custom setting to '' — not NULL — at COMMIT/ROLLBACK. The RLS predicate
 *    uses NULLIF(current_setting(...), '') so that '' and NULL both mean
 *    "no tenant in context" → zero rows, never a 22P02 cast error.
 * 3. The RLS policies generated in `src/db/schema/rls.ts` compare every row
 *    against `current_setting('app.org_id', true)`. Unscoped ⇒ NULL ⇒ no rows.
 *    Fail closed.
 *
 * The application connects with a role that is NOT the table owner and NOT a
 * superuser, so RLS is enforced on its connections. The owner role (used by
 * migrations) bypasses RLS by design — see `tests/integration/isolation.test.ts`
 * which proves the distinction.
 *
 * Usage
 * -----
 *   const db = await withTenantDb(orgId, async (tenant) => {
 *     return tenant.select().from(products);
 *   });
 *
 * Do NOT construct a Drizzle client directly against the pool in feature code.
 * `getDb()` in `client.ts` is reserved for platform-level / migration work.
 */
export type TenantDb = NodePgDatabase<typeof schema>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

let pool: Pool | undefined;

/**
 * Fail closed before a tenant pool gives out a newly-created connection if
 * DATABASE_URL is not a dedicated least-privilege runtime role. RLS is not a boundary for a table owner,
 * superuser, or BYPASSRLS role; FORCE RLS is also required on the tenant tables
 * so accidental owner connections cannot silently become the normal path.
 *
 * This is a runtime guard, not a substitute for provisioning separate DB
 * principals or reviewing grants. It intentionally checks effective role
 * memberships and high-risk table privileges, not merely the login's direct
 * flags.
 */
function verifyTenantRuntimeRole(client: PoolClient, done: (error?: Error) => void): void {
  void client.query<{
        session_role: string;
        current_role: string;
        can_login: boolean;
        is_superuser: boolean;
        bypass_rls: boolean;
        owns_rls_table: boolean;
        has_privileged_membership: boolean;
        rls_table_count: number;
        rls_without_force_count: number;
        can_truncate_rls_table: boolean;
        can_trigger_rls_table: boolean;
      }>(`
        SELECT
          session_user::text AS session_role,
          current_user::text AS current_role,
          role.rolcanlogin AS can_login,
          role.rolsuper AS is_superuser,
          role.rolbypassrls AS bypass_rls,
          EXISTS (
            SELECT 1
            FROM pg_class AS relation
            JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
            WHERE namespace.nspname = 'public'
              AND relation.relkind IN ('r', 'p')
              AND relation.relrowsecurity
              AND (
                relation.relowner = role.oid
                OR pg_has_role(role.oid, relation.relowner, 'MEMBER')
              )
          ) AS owns_rls_table,
          EXISTS (
            SELECT 1
            FROM pg_roles AS privileged
            WHERE (privileged.rolsuper OR privileged.rolbypassrls)
              AND (
                privileged.oid = role.oid
                OR pg_has_role(role.oid, privileged.oid, 'MEMBER')
              )
          ) AS has_privileged_membership,
          (
            SELECT count(*)::int
            FROM pg_class AS relation
            JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
            WHERE namespace.nspname = 'public'
              AND relation.relkind IN ('r', 'p')
              AND relation.relrowsecurity
          ) AS rls_table_count,
          (
            SELECT count(*)::int
            FROM pg_class AS relation
            JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
            WHERE namespace.nspname = 'public'
              AND relation.relkind IN ('r', 'p')
              AND relation.relrowsecurity
              AND NOT relation.relforcerowsecurity
          ) AS rls_without_force_count,
          EXISTS (
            SELECT 1
            FROM pg_class AS relation
            JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
            WHERE namespace.nspname = 'public'
              AND relation.relkind IN ('r', 'p')
              AND relation.relrowsecurity
              AND has_table_privilege(role.rolname, relation.oid, 'TRUNCATE')
          ) AS can_truncate_rls_table,
          EXISTS (
            SELECT 1
            FROM pg_class AS relation
            JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
            WHERE namespace.nspname = 'public'
              AND relation.relkind IN ('r', 'p')
              AND relation.relrowsecurity
              AND has_table_privilege(role.rolname, relation.oid, 'TRIGGER')
          ) AS can_trigger_rls_table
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
        role.bypass_rls ||
        role.owns_rls_table ||
        role.has_privileged_membership ||
        role.rls_table_count === 0 ||
        role.rls_without_force_count !== 0 ||
        role.can_truncate_rls_table ||
        role.can_trigger_rls_table
      ) {
        done(
          new Error(
            "Unsafe DATABASE_URL role configuration. Tenant access requires a dedicated LOGIN role without SUPERUSER/BYPASSRLS, table ownership, privileged role memberships, TRUNCATE/TRIGGER privileges, and with FORCE RLS on every RLS-enabled public table.",
          ),
        );
        return;
      }
      done();
    })
    .catch(() => {
      done(new Error("Could not verify DATABASE_URL role safety; refusing the connection."));
    });
}

export function getTenantPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: requireEnv("DATABASE_URL"),
      max: Number(process.env.DATABASE_POOL_MAX ?? 10),
      // Neon's pooler expects short-lived, idle-reaped connections.
      idleTimeoutMillis: Number(process.env.DATABASE_IDLE_MS ?? 30_000),
      connectionTimeoutMillis: Number(process.env.DATABASE_CONNECT_MS ?? 10_000),
      verify: verifyTenantRuntimeRole,
    });
    // pg emits this event for idle clients only; query failures reject their
    // promises. Handle shutdown/network idle-client errors so they cannot
    // become unhandled process exceptions.
    pool.on("error", () => {});
  }
  return pool;
}

/** For scripts and tests that need a clean shutdown. */
export async function closeTenantPool(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

/**
 * Run `fn` with a Drizzle client that can only see `orgId`'s rows.
 * The work is committed atomically; any error rolls everything back.
 */
export async function withTenantDb<T>(
  orgId: string,
  fn: (db: TenantDb, client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(orgId)) {
    // Fail fast, and loudly: an invalid org id is a programming bug, not data.
    throw new Error(`withTenantDb: invalid organization id: ${orgId}`);
  }
  const client = await getTenantPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const db = drizzle(client, { schema }) as TenantDb;
    const result = await fn(db, client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {
      /* connection may be gone; release will handle it */
    });
    throw err;
  } finally {
    client.release();
  }
}
