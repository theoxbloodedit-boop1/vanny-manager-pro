import {
  pgTable,
  uuid,
  text,
  boolean,
  timestamp,
  uniqueIndex,
  index,
  integer,
  bigint,
  jsonb,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { businessSectorEnum, currencyEnum } from "./enums";
import { tenantIsolationPolicy } from "./rls";

/**
 * Organizations are managed by Better Auth's organization plugin (ADR-0002).
 * This table holds the *business* attributes that Better Auth does not:
 * Better Auth owns identity, membership and roles; we own the business profile.
 *
 * It is tenant-scoped by its own primary key, not by an `org_id` column.
 */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    /** Better Auth fields (written by the organization plugin). */
    logo: text("logo"),
    metadata: text("metadata"), // JSON string, managed by Better Auth
    businessSector: businessSectorEnum("business_sector").notNull(),
    baseCurrency: currencyEnum("base_currency").notNull().default("USD"),
    /** CDF has no sub-unit in practice; merchants round change to 50 or 100. */
    fxRoundingStepCdf: integer("fx_rounding_step_cdf").notNull().default(100),
    timezone: text("timezone").notNull().default("Africa/Kinshasa"),
    /** 0023 — point-of-sale mode chosen by the Owner: free | simple | expert. */
    posMode: text("pos_mode").notNull().default("free"),
    /**
     * Access state, maintained by the PLATFORM only (migration 0021 trigger
     * refuses any change from a tenant connection):
     * "active" | "read_only" | "suspended" — manual sanction by the SaaS admin.
     */
    status: text("status").notNull().default("active"),
    /** Automatic read-only from this instant (subscription end + grace). NULL = never. */
    billingLockAt: timestamp("billing_lock_at", { withTimezone: true }),
    /** Message from VANNY shown to the client (reason of a sanction…). */
    accessNote: text("access_note"),
    /**
     * ADR-0015 — tenant theming: id of a tone from the STATIC catalog
     * (src/themes/themes.ts). NULL = neutral (current UI). No SQL CHECK on
     * purpose: the catalog evolves in code, so validation is app-side and
     * fail-closed (unknown value → neutral render, never a 500).
     */
    themeId: text("theme_id"),
    /**
     * ADR-0020 — tenant BRANDING. Display name shown in the tenant header /
     * login. NULL = fall back to the org `name`.
     */
    brandName: text("brand_name"),
    /**
     * ADR-0020 — tenant logo (data URL, base64). Shown in header + login.
     * NULL = use the VANNY mark. Validated app-side (image type + max size).
     */
    logoUrl: text("logo_url"),
    /**
     * ADR-0020 — accent color override (#RRGGBB). NULL = use the theme's
     * accent. Validated app-side; unknown → theme accent (fail-closed).
     */
    brandColor: text("brand_color"),
    /** Per-currency targets for the vault savings progress (minor units). */
    vaultGoalUsdMinor: bigint("vault_goal_usd_minor", { mode: "number" }).notNull().default(0),
    vaultGoalCdfMinor: bigint("vault_goal_cdf_minor", { mode: "number" }).notNull().default(0),
    /** 0028 — default credit term (days) for credit sales without a due date. */
    creditDaysDefault: integer("credit_days_default").notNull().default(30),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("organizations_slug_idx").on(t.slug),
    tenantIsolationPolicy(t.id),
  ],
).enableRLS();

export const branches = pgTable(
  "branches",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    address: text("address"),
    phone: text("phone"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // 0024 — multi-succursales.
    /** Short unique code per org (case-insensitive), e.g. "BAR-01". */
    code: text("code"),
    /** Main trade of the branch (FK activities, ON DELETE SET NULL — migration 0024). */
    primaryActivityId: uuid("primary_activity_id"),
    allowedCurrencies: text("allowed_currencies").array().notNull().default(sql`'{USD,CDF}'::text[]`),
    /** Responsible person (user id); also gets a "manager" assignment. */
    managerUserId: text("manager_user_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("branches_org_idx").on(t.orgId),
    uniqueIndex("branches_org_name_uq").on(t.orgId, t.name),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();

/**
 * Branch-level access grant: which user may operate at which branch.
 *
 * The ORG-LEVEL role (owner/admin/manager/cashier/...) lives in Better Auth's
 * `member` table. This table answers a different question: "is this person
 * allowed to work AT this branch?" A cashier with no row here for branch B
 * gets a 403, not an empty list (Gate 1, ADR-0001).
 *
 * `userId` references the Better Auth `user` table (text id), so this table
 * has no typed FK to it (cross-schema string) — integrity is enforced in the
 * service layer and covered by tests.
 */
export const branchAccess = pgTable(
  "branch_access",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id")
      .notNull()
      .references(() => branches.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    grantedBy: text("granted_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // 0024 — the access row IS the staff assignment for this branch.
    /** Role IN THIS BRANCH. NULL = inherits the member's main role (pre-0024 rows). */
    role: text("role"),
    /** Free-text job title ("Responsable bar", "Caissière du soir"…). */
    jobTitle: text("job_title"),
    permissionGrants: text("permission_grants").array().notNull().default(sql`'{}'::text[]`),
    permissionDenies: text("permission_denies").array().notNull().default(sql`'{}'::text[]`),
    /** active | suspended — suspended blocks THIS branch only, immediately. */
    status: text("status").notNull().default("active"),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("branch_access_branch_user_uq").on(t.branchId, t.userId),
    index("branch_access_user_idx").on(t.userId),
    tenantIsolationPolicy(t.orgId),
  ],
).enableRLS();
