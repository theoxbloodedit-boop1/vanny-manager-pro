ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "vault_goal_usd_minor" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "vault_goal_cdf_minor" bigint DEFAULT 0 NOT NULL;
