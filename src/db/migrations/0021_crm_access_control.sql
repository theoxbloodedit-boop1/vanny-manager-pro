-- SaaS CRM — access control (sanctions) + editable platform settings.
-- Additive only: two nullable columns on organizations, one new table,
-- one guard trigger. No existing data is modified. Re-runnable.

-- 1. Access state of a tenant, maintained by the PLATFORM (never the tenant):
--    organizations.status    : 'active' | 'read_only' | 'suspended' (manual sanction)
--    billing_lock_at         : automatic read-only from this instant (due date + grace)
--    access_note             : message from VANNY shown to the client
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "billing_lock_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "access_note" text;--> statement-breakpoint

-- 2. A tenant connection (app.org_id set by withTenantDb) can NEVER change its
--    own access state, whatever the application code does (defense in depth).
CREATE OR REPLACE FUNCTION prevent_tenant_access_change() RETURNS trigger AS $$
BEGIN
  IF coalesce(current_setting('app.org_id', true), '') <> ''
     AND (NEW.status IS DISTINCT FROM OLD.status
          OR NEW.billing_lock_at IS DISTINCT FROM OLD.billing_lock_at
          OR NEW.access_note IS DISTINCT FROM OLD.access_note) THEN
    RAISE EXCEPTION 'organization access state is managed by the platform';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS organizations_access_guard ON "organizations";--> statement-breakpoint
CREATE TRIGGER organizations_access_guard
  BEFORE UPDATE ON "organizations"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_tenant_access_change();--> statement-breakpoint

-- 3. Payments remember the due date / status they replaced, so that a
--    reversal restores the subscription EXACTLY (append-only ledger kept).
ALTER TABLE "platform_payments" ADD COLUMN IF NOT EXISTS "period_end_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_payments" ADD COLUMN IF NOT EXISTS "period_end_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_payments" ADD COLUMN IF NOT EXISTS "status_before" text;--> statement-breakpoint

-- 4. Platform settings editable from the console (prices, trial, grace…).
CREATE TABLE IF NOT EXISTS "platform_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text
);--> statement-breakpoint
-- Platform-only: RLS ON + FORCE, no policy (tenant role sees nothing).
ALTER TABLE "platform_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- 5. Grant to the control-plane role (the one that can INSERT billing_events).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT DISTINCT g.grantee
    FROM information_schema.role_table_grants g
    WHERE g.table_schema = 'public' AND g.table_name = 'billing_events'
      AND g.privilege_type = 'INSERT'
      AND g.grantee <> (SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'billing_events')
      AND g.grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE platform_settings TO %I', r.grantee);
  END LOOP;
END $$;
