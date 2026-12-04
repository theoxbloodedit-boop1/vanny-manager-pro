-- SaaS CRM for the platform admin console (/platform).
-- Additive only: two new tables, no change to existing tables or data.
CREATE TABLE IF NOT EXISTS "platform_payments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"subscription_id" uuid,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"method" text NOT NULL,
	"reference" text,
	"months" integer DEFAULT 1 NOT NULL,
	"paid_at" timestamp with time zone NOT NULL,
	"operator_id" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "platform_client_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL REFERENCES "public"."organizations"("id") ON DELETE cascade,
	"operator_id" text NOT NULL,
	"kind" text NOT NULL,
	"body" text NOT NULL,
	"due_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "platform_payments_org_idx" ON "platform_payments" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "platform_payments_paid_idx" ON "platform_payments" USING btree ("paid_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "platform_client_notes_org_idx" ON "platform_client_notes" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "platform_client_notes_due_idx" ON "platform_client_notes" USING btree ("due_at");--> statement-breakpoint
-- Platform-only data: RLS ON + FORCE with NO policy. The tenant runtime role
-- (NOBYPASSRLS) can neither read nor write these rows even though default
-- privileges grant it DML; only the control-plane/auth role (BYPASSRLS) can.
-- FORCE is REQUIRED: the tenant pool refuses to start if any RLS-enabled
-- public table lacks FORCE (src/db/tenant.ts) — same rule as migration 0019.
ALTER TABLE "platform_payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_payments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_client_notes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_client_notes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Payments are APPEND-ONLY (same rule as billing_events, ADR-0019).
CREATE OR REPLACE FUNCTION prevent_platform_payments_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'platform_payments is append-only (corrections are new rows)';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS platform_payments_append_only ON "platform_payments";--> statement-breakpoint
CREATE TRIGGER platform_payments_append_only
  BEFORE UPDATE OR DELETE ON "platform_payments"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_platform_payments_mutation();--> statement-breakpoint
-- Grant the new tables to whichever role already manages billing (the role
-- that can INSERT into billing_events, other than its owner) — i.e. the
-- control-plane/auth role, whatever its name is in this environment.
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
    EXECUTE format('GRANT SELECT, INSERT ON TABLE platform_payments TO %I', r.grantee);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE platform_client_notes TO %I', r.grantee);
  END LOOP;
END $$;
