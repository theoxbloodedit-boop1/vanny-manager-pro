-- 0028 — CRÉDIT CLIENT : échéances + relances ; COFFRE-FORT : obligations mensuelles.
-- Additive only (no data rewritten).
--   * sales.credit_due_on        : due date of a credit sale (NULL = sale date
--                                  + the org's default credit term).
--   * organizations.credit_days_default : default credit term in days (30).
--   * receivable_reminders       : append-only log of every follow-up
--                                  (WhatsApp, call, visit…) + payment promise.
--   * vault_obligations.repeat_monthly : rent, salaries… recreated next month
--                                  once fully paid.
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "credit_due_on" date;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "credit_days_default" integer NOT NULL DEFAULT 30;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "organizations" ADD CONSTRAINT "organizations_credit_days_check" CHECK ("credit_days_default" BETWEEN 1 AND 365);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
ALTER TABLE "vault_obligations" ADD COLUMN IF NOT EXISTS "repeat_monthly" boolean NOT NULL DEFAULT false;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "receivable_reminders" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "sale_id" uuid NOT NULL,
  "customer_id" uuid NOT NULL,
  "channel" text NOT NULL CHECK ("channel" IN ('whatsapp','call','visit','sms','other')),
  "note" text CHECK ("note" IS NULL OR length("note") <= 300),
  "promised_on" date,
  "created_by" text NOT NULL REFERENCES "user"("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "receivable_reminders_sale_org_fk" FOREIGN KEY ("sale_id", "org_id") REFERENCES "sales"("id", "org_id") ON DELETE CASCADE,
  CONSTRAINT "receivable_reminders_customer_org_fk" FOREIGN KEY ("customer_id", "org_id") REFERENCES "customers"("id", "org_id") ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "receivable_reminders_sale_idx" ON "receivable_reminders" ("org_id", "sale_id", "created_at");--> statement-breakpoint
ALTER TABLE "receivable_reminders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "receivable_reminders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS "tenant_isolation" ON "receivable_reminders";--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "receivable_reminders" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_receivable_reminder_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = OLD.org_id) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.id = OLD.sale_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'receivable_reminders is append-only';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "receivable_reminders_append_only" ON "receivable_reminders";--> statement-breakpoint
CREATE TRIGGER "receivable_reminders_append_only"
  BEFORE UPDATE OR DELETE ON "receivable_reminders"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_receivable_reminder_mutation();--> statement-breakpoint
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
    EXECUTE format('GRANT SELECT, INSERT ON TABLE receivable_reminders TO %I', r.grantee);
  END LOOP;
END $$;
