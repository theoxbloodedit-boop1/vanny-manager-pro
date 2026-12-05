-- Online subscription payment (SasPay hosted checkout).
-- Additive only: one new table, no change to existing tables or data.
--
-- One row per payment attempt started by a client owner/admin. The row is the
-- link between VANNY (org, plan, months, amount computed server-side) and the
-- provider (checkout session, then transaction). A row becomes `paid` only
-- after VANNY itself re-verified the payment with the provider (session PAID +
-- transaction SUCCESS + same amount + same currency) — never on the strength
-- of a webhook alone. `provider_transaction_id` is UNIQUE: one provider
-- payment can never renew a subscription twice.
CREATE TABLE IF NOT EXISTS "subscription_checkouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"subscription_id" uuid,
	"created_by" text NOT NULL,
	"plan" text NOT NULL,
	"months" integer NOT NULL,
	"currency" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"provider" text DEFAULT 'saspay' NOT NULL,
	"provider_env" text NOT NULL,
	"provider_session_id" text,
	"checkout_url" text,
	"status" text DEFAULT 'creating' NOT NULL,
	"provider_transaction_id" text,
	"provider_reference" text,
	"net_amount_minor" bigint,
	"platform_payment_id" uuid,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "subscription_checkouts_currency_ck" CHECK ("currency" IN ('USD', 'CDF')),
	CONSTRAINT "subscription_checkouts_amount_ck" CHECK ("amount_minor" > 0),
	CONSTRAINT "subscription_checkouts_months_ck" CHECK ("months" BETWEEN 1 AND 24),
	CONSTRAINT "subscription_checkouts_env_ck" CHECK ("provider_env" IN ('live', 'sandbox')),
	CONSTRAINT "subscription_checkouts_status_ck" CHECK ("status" IN ('creating', 'pending', 'paid', 'expired', 'cancelled', 'failed', 'review'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_checkouts_session_uq" ON "subscription_checkouts" USING btree ("provider", "provider_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_checkouts_tx_uq" ON "subscription_checkouts" USING btree ("provider", "provider_transaction_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subscription_checkouts_org_idx" ON "subscription_checkouts" USING btree ("org_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subscription_checkouts_open_idx" ON "subscription_checkouts" USING btree ("created_at") WHERE "status" IN ('creating', 'pending');--> statement-breakpoint
-- Platform-only data: RLS ON + FORCE with NO policy (same rule as 0020). The
-- tenant runtime role (NOBYPASSRLS) can neither read nor write these rows;
-- only the control-plane/auth role (BYPASSRLS) can.
ALTER TABLE "subscription_checkouts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscription_checkouts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Grant to whichever role already manages billing (INSERT on billing_events,
-- other than the owner) — the control-plane/auth role, whatever its name.
-- No DELETE: attempts are kept as an audit trail.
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
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE subscription_checkouts TO %I', r.grantee);
  END LOOP;
END $$;
