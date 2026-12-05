-- 0025 — CHAT : pièces jointes (photo, message vocal, fichier).
-- One attachment per message. The message row keeps a short text (caption or
-- an automatic label such as « 📷 Photo ») so previews and notifications keep
-- working unchanged. Bytes live in their own table: the message list never
-- loads them; they are served one by one by /api/chat/attachments/[id] after
-- the same channel check as the messages. Append-only, like chat_messages.
CREATE TABLE IF NOT EXISTS "chat_attachments" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "message_id" uuid NOT NULL UNIQUE REFERENCES "chat_messages"("id") ON DELETE CASCADE,
  "channel" text NOT NULL CHECK (length("channel") BETWEEN 4 AND 200),
  "kind" text NOT NULL CHECK ("kind" IN ('image','audio','file')),
  "mime" text NOT NULL CHECK (length("mime") BETWEEN 3 AND 100),
  "file_name" text NOT NULL CHECK (length("file_name") BETWEEN 1 AND 160),
  "size_bytes" integer NOT NULL CHECK ("size_bytes" BETWEEN 1 AND 3000000),
  "duration_sec" integer CHECK ("duration_sec" IS NULL OR "duration_sec" BETWEEN 0 AND 600),
  "data" bytea NOT NULL,
  "created_by" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "created_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_attachments_org_idx" ON "chat_attachments" ("org_id", "created_at");--> statement-breakpoint
ALTER TABLE "chat_attachments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_attachments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS "tenant_isolation" ON "chat_attachments";--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "chat_attachments" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_chat_attachment_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = OLD.org_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'chat_attachments is append-only';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "chat_attachments_append_only" ON "chat_attachments";--> statement-breakpoint
CREATE TRIGGER "chat_attachments_append_only"
  BEFORE UPDATE OR DELETE ON "chat_attachments"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_chat_attachment_mutation();--> statement-breakpoint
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
    EXECUTE format('GRANT SELECT, INSERT ON TABLE chat_attachments TO %I', r.grantee);
  END LOOP;
END $$;
