-- 0023 — Équipe pro (statut + droits à la carte), notifications (tableau de bord
-- + Web Push), chat d'équipe, mode de vente imposé par l'Owner.
-- STRICTLY ADDITIVE: no table/column dropped, no row deleted or rewritten.
-- Every new tenant table: RLS + tenant_isolation + FORCE (ADR-0019).

-- 1. Member controls (one optional row per member; no row = active, role defaults).
CREATE TABLE IF NOT EXISTS "member_controls" (
  "member_id" text PRIMARY KEY REFERENCES "member"("id") ON DELETE CASCADE,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "status" text NOT NULL DEFAULT 'active' CHECK ("status" IN ('active','suspended','removed')),
  "status_reason" text CHECK ("status_reason" IS NULL OR length("status_reason") <= 300),
  "permission_grants" text[] NOT NULL DEFAULT '{}'::text[],
  "permission_denies" text[] NOT NULL DEFAULT '{}'::text[],
  "notification_mutes" text[] NOT NULL DEFAULT '{}'::text[],
  "updated_by" text,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "member_controls_org_idx" ON "member_controls" ("org_id");--> statement-breakpoint
ALTER TABLE "member_controls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "member_controls" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "member_controls" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 2. In-app notifications (the bell). One row per recipient.
CREATE TABLE IF NOT EXISTS "notifications" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "recipient_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "type" text NOT NULL CHECK (length("type") BETWEEN 1 AND 40),
  "title" text NOT NULL CHECK (length("title") BETWEEN 1 AND 140),
  "body" text CHECK ("body" IS NULL OR length("body") <= 500),
  "link" text CHECK ("link" IS NULL OR length("link") <= 300),
  "dedupe_key" text,
  "read_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notifications_recipient_idx" ON "notifications" ("org_id", "recipient_user_id", "created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "notifications_dedupe_uq" ON "notifications" ("org_id", "recipient_user_id", "dedupe_key") WHERE "dedupe_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notifications" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notifications" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 3. Web Push subscriptions (phone / computer notifications, app closed).
CREATE TABLE IF NOT EXISTS "push_subscriptions" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "endpoint" text NOT NULL CHECK (length("endpoint") BETWEEN 10 AND 1000),
  "p256dh" text NOT NULL CHECK (length("p256dh") <= 200),
  "auth" text NOT NULL CHECK (length("auth") <= 100),
  "user_agent" text,
  "created_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "push_subscriptions_endpoint_uq" ON "push_subscriptions" ("org_id", "endpoint");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "push_subscriptions_user_idx" ON "push_subscriptions" ("org_id", "user_id");--> statement-breakpoint
ALTER TABLE "push_subscriptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "push_subscriptions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "push_subscriptions" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 4. Team chat: messages are append-only; read markers per user and channel.
--    channel = 'team' | 'branch:<uuid>' | 'dm:<userA>|<userB>' (sorted ids).
CREATE TABLE IF NOT EXISTS "chat_messages" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "channel" text NOT NULL CHECK (length("channel") BETWEEN 4 AND 200),
  "sender_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "sender_name" text NOT NULL,
  "body" text NOT NULL CHECK (length(btrim("body")) BETWEEN 1 AND 2000),
  "created_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_messages_channel_idx" ON "chat_messages" ("org_id", "channel", "created_at");--> statement-breakpoint
ALTER TABLE "chat_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_messages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "chat_messages" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_chat_message_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = OLD.org_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'chat_messages is append-only';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "chat_messages_append_only" ON "chat_messages";--> statement-breakpoint
CREATE TRIGGER "chat_messages_append_only"
  BEFORE UPDATE OR DELETE ON "chat_messages"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_chat_message_mutation();--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "chat_reads" (
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "channel" text NOT NULL,
  "last_read_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("org_id", "user_id", "channel")
);--> statement-breakpoint
ALTER TABLE "chat_reads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_reads" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "chat_reads" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 5. Point-of-sale mode chosen by the Owner: free choice, or imposed.
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "pos_mode" text NOT NULL DEFAULT 'free';--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "organizations" ADD CONSTRAINT "organizations_pos_mode_check" CHECK ("pos_mode" IN ('free','simple','expert'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint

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
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_controls, notifications, push_subscriptions, chat_reads TO %I', r.grantee);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE chat_messages TO %I', r.grantee);
  END LOOP;
END $$;
