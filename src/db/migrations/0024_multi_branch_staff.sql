-- 0024 — Multi-succursales : activité(s) par succursale, affectations du
-- personnel par succursale (rôle, fonction, droits, statut) + historique
-- immuable, transferts de stock en 2 étapes (expédition → réception).
-- STRICTLY ADDITIVE: no table/column dropped, no row deleted or rewritten.
-- Existing branch_access rows keep working (role NULL = inherits the member role).
-- Every new tenant table: RLS + tenant_isolation + FORCE (ADR-0019).

-- 1. Branches: code, primary activity, allowed currencies, manager.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "code" text;--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "primary_activity_id" uuid REFERENCES "activities"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "allowed_currencies" text[] NOT NULL DEFAULT '{USD,CDF}'::text[];--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "manager_user_id" text;--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "updated_at" timestamptz NOT NULL DEFAULT now();--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "branches" ADD CONSTRAINT "branches_code_check" CHECK ("code" IS NULL OR "code" ~ '^[A-Za-z0-9_-]{1,20}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "branches" ADD CONSTRAINT "branches_currencies_check" CHECK (cardinality("allowed_currencies") >= 1 AND "allowed_currencies" <@ ARRAY['USD','CDF']::text[]);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "branches_org_code_uq" ON "branches" ("org_id", lower("code")) WHERE "code" IS NOT NULL;--> statement-breakpoint

-- 2. Activities sold in a branch (none = whole catalogue, as before).
CREATE TABLE IF NOT EXISTS "branch_activities" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "branch_id" uuid NOT NULL REFERENCES "branches"("id") ON DELETE CASCADE,
  "activity_id" uuid NOT NULL REFERENCES "activities"("id") ON DELETE CASCADE,
  "created_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "branch_activities_uq" ON "branch_activities" ("branch_id", "activity_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "branch_activities_org_idx" ON "branch_activities" ("org_id");--> statement-breakpoint
ALTER TABLE "branch_activities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch_activities" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "branch_activities" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 3. Staff assignment = branch_access + role / job title / rights / status.
ALTER TABLE "branch_access" ADD COLUMN IF NOT EXISTS "role" text;--> statement-breakpoint
ALTER TABLE "branch_access" ADD COLUMN IF NOT EXISTS "job_title" text;--> statement-breakpoint
ALTER TABLE "branch_access" ADD COLUMN IF NOT EXISTS "permission_grants" text[] NOT NULL DEFAULT '{}'::text[];--> statement-breakpoint
ALTER TABLE "branch_access" ADD COLUMN IF NOT EXISTS "permission_denies" text[] NOT NULL DEFAULT '{}'::text[];--> statement-breakpoint
ALTER TABLE "branch_access" ADD COLUMN IF NOT EXISTS "status" text NOT NULL DEFAULT 'active';--> statement-breakpoint
ALTER TABLE "branch_access" ADD COLUMN IF NOT EXISTS "updated_by" text;--> statement-breakpoint
ALTER TABLE "branch_access" ADD COLUMN IF NOT EXISTS "updated_at" timestamptz NOT NULL DEFAULT now();--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "branch_access" ADD CONSTRAINT "branch_access_role_check" CHECK ("role" IS NULL OR "role" IN ('admin','manager','cashier','seller','stock_manager','accountant'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "branch_access" ADD CONSTRAINT "branch_access_status_check" CHECK ("status" IN ('active','suspended'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "branch_access" ADD CONSTRAINT "branch_access_job_title_check" CHECK ("job_title" IS NULL OR length("job_title") <= 60);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint

-- 4. Immutable assignment history (who / where / what / by whom / when).
CREATE TABLE IF NOT EXISTS "branch_access_history" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "branch_id" uuid NOT NULL,
  "branch_name" text,
  "user_id" text NOT NULL,
  "action" text NOT NULL CHECK ("action" IN ('assigned','updated','suspended','reactivated','revoked')),
  "role" text,
  "job_title" text,
  "detail" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "actor_id" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "branch_access_history_user_idx" ON "branch_access_history" ("org_id", "user_id", "created_at");--> statement-breakpoint
ALTER TABLE "branch_access_history" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch_access_history" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "branch_access_history" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_branch_access_history_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = OLD.org_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'branch_access_history is append-only';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "branch_access_history_append_only" ON "branch_access_history";--> statement-breakpoint
CREATE TRIGGER "branch_access_history_append_only"
  BEFORE UPDATE OR DELETE ON "branch_access_history"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_branch_access_history_mutation();--> statement-breakpoint

-- 5. Two-step stock transfers (shipping → receiving). Movements stay in
--    stock_movements (append-only): transfer_out on ship, transfer_in on receive.
CREATE TABLE IF NOT EXISTS "stock_transfers" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "reference" text NOT NULL,
  "from_branch_id" uuid NOT NULL REFERENCES "branches"("id"),
  "to_branch_id" uuid NOT NULL REFERENCES "branches"("id"),
  "status" text NOT NULL DEFAULT 'in_transit' CHECK ("status" IN ('in_transit','received','cancelled')),
  "note" text CHECK ("note" IS NULL OR length("note") <= 300),
  "idempotency_key" text,
  "shipped_by" text NOT NULL,
  "shipped_at" timestamptz NOT NULL DEFAULT now(),
  "received_by" text,
  "received_at" timestamptz,
  "cancelled_by" text,
  "cancelled_at" timestamptz,
  CHECK ("from_branch_id" <> "to_branch_id")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "stock_transfers_idem_uq" ON "stock_transfers" ("org_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_transfers_org_status_idx" ON "stock_transfers" ("org_id", "status", "shipped_at");--> statement-breakpoint
ALTER TABLE "stock_transfers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_transfers" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_transfers" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_transfer_items" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "transfer_id" uuid NOT NULL REFERENCES "stock_transfers"("id") ON DELETE CASCADE,
  "product_id" uuid NOT NULL REFERENCES "products"("id"),
  "variant_id" uuid,
  "batch_id" uuid,
  "qty" integer NOT NULL CHECK ("qty" > 0)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_transfer_items_transfer_idx" ON "stock_transfer_items" ("transfer_id");--> statement-breakpoint
ALTER TABLE "stock_transfer_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_transfer_items" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stock_transfer_items" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 6. Grants: same runtime role(s) that already write products.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT DISTINCT g.grantee
    FROM information_schema.role_table_grants g
    WHERE g.table_schema = 'public' AND g.table_name = 'products'
      AND g.privilege_type = 'INSERT'
      AND g.grantee <> (SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'products')
      AND g.grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE branch_activities, stock_transfers, stock_transfer_items TO %I', r.grantee);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE branch_access_history TO %I', r.grantee);
  END LOOP;
END $$;
