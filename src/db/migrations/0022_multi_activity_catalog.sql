-- 0022 — Catalogue multi-activités (docs/SPECIFICATION-UX-MULTI-ACTIVITY-CATALOG.md).
-- STRICTLY ADDITIVE: no table/column dropped, no row deleted or rewritten.
-- Legacy products get activity_id NULL, item_type 'simple', unit_factor 1 and
-- behave exactly as before. Every new tenant table: RLS + tenant_isolation +
-- FORCE (ADR-0019). The stock ledger stays append-only (ADR-0004).

-- 1. New stock movement types (ledger enum is extended, never rewritten).
ALTER TYPE "stock_movement_type" ADD VALUE IF NOT EXISTS 'loss';--> statement-breakpoint
ALTER TYPE "stock_movement_type" ADD VALUE IF NOT EXISTS 'breakage';--> statement-breakpoint
ALTER TYPE "stock_movement_type" ADD VALUE IF NOT EXISTS 'expiry';--> statement-breakpoint
ALTER TYPE "stock_movement_type" ADD VALUE IF NOT EXISTS 'consumption';--> statement-breakpoint

-- 2. Activities (one company, several trades).
CREATE TABLE IF NOT EXISTS "activities" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "sector" text NOT NULL CHECK ("sector" IN ('clothing','bar_restaurant','pharmacy','salon','grocery','general')),
  "name" text NOT NULL CHECK (length(btrim("name")) BETWEEN 1 AND 80),
  "is_active" boolean NOT NULL DEFAULT true,
  "sort_order" integer NOT NULL DEFAULT 0,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "activities_id_org_uq" UNIQUE ("id", "org_id")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "activities_org_name_uq" ON "activities" ("org_id", lower("name"));--> statement-breakpoint
ALTER TABLE "activities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activities" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "activities" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 3. Categories belong (optionally) to an activity; name unique per activity.
ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "activity_id" uuid;--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_activity_org_fk" FOREIGN KEY ("activity_id", "org_id") REFERENCES "activities"("id", "org_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "categories_org_activity_name_uq" ON "categories" ("org_id", COALESCE("activity_id", '00000000-0000-0000-0000-000000000000'::uuid), "name");--> statement-breakpoint
DROP INDEX IF EXISTS "categories_org_name_uq";--> statement-breakpoint

-- 4. Products: activity, item type, exact unit conversion, trade attributes.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "activity_id" uuid;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "item_type" text NOT NULL DEFAULT 'simple';--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "base_unit" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "unit_factor" integer NOT NULL DEFAULT 1;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "attributes" jsonb NOT NULL DEFAULT '{}'::jsonb;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "consume_recipe" boolean NOT NULL DEFAULT false;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "requires_prescription" boolean NOT NULL DEFAULT false;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_activity_org_fk" FOREIGN KEY ("activity_id", "org_id") REFERENCES "activities"("id", "org_id");--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_item_type_check" CHECK ("item_type" IN ('simple','variant','batch','serial','service','recipe'));--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_item_type_service_check" CHECK ("item_type" <> 'service' OR "kind" = 'service');--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_unit_factor_check" CHECK ("unit_factor" BETWEEN 1 AND 1000000);--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_attributes_object_check" CHECK (jsonb_typeof("attributes") = 'object');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "products_org_activity_idx" ON "products" ("org_id", "activity_id");--> statement-breakpoint

-- 5. Variants: structured attributes, own cost and threshold.
ALTER TABLE "product_variants" ADD COLUMN IF NOT EXISTS "attributes" jsonb NOT NULL DEFAULT '{}'::jsonb;--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN IF NOT EXISTS "cost_usd_minor" bigint;--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN IF NOT EXISTS "cost_cdf_minor" bigint;--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN IF NOT EXISTS "low_stock_threshold" integer;--> statement-breakpoint
ALTER TABLE "product_variants" ADD CONSTRAINT "product_variants_attributes_object_check" CHECK (jsonb_typeof("attributes") = 'object');--> statement-breakpoint

-- 6. Packagings = units & conversions (factor in BASE units, integer → exact).
CREATE TABLE IF NOT EXISTS "product_packagings" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "product_id" uuid NOT NULL,
  "label" text NOT NULL CHECK (length(btrim("label")) BETWEEN 1 AND 40),
  "factor" integer NOT NULL CHECK ("factor" BETWEEN 1 AND 100000000),
  "barcode" text,
  "price_usd_minor" bigint CHECK ("price_usd_minor" IS NULL OR "price_usd_minor" > 0),
  "price_cdf_minor" bigint CHECK ("price_cdf_minor" IS NULL OR "price_cdf_minor" > 0),
  "cost_usd_minor" bigint CHECK ("cost_usd_minor" IS NULL OR "cost_usd_minor" >= 0),
  "cost_cdf_minor" bigint CHECK ("cost_cdf_minor" IS NULL OR "cost_cdf_minor" >= 0),
  "can_sell" boolean NOT NULL DEFAULT false,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "product_packagings_id_org_uq" UNIQUE ("id", "org_id"),
  CONSTRAINT "product_packagings_product_org_fk" FOREIGN KEY ("product_id", "org_id") REFERENCES "products"("id", "org_id") ON DELETE CASCADE
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "product_packagings_product_label_uq" ON "product_packagings" ("product_id", lower("label"));--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_packagings_org_barcode_idx" ON "product_packagings" ("org_id", "barcode");--> statement-breakpoint
ALTER TABLE "product_packagings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_packagings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "product_packagings" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 7. Batches / lots (pharmacy, perishables). Quantities live in the ledger.
CREATE TABLE IF NOT EXISTS "product_batches" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "product_id" uuid NOT NULL,
  "variant_id" uuid,
  "lot_number" text NOT NULL CHECK (length(btrim("lot_number")) BETWEEN 1 AND 64),
  "manufactured_on" date,
  "expires_on" date,
  "blocked_at" timestamptz,
  "blocked_reason" text,
  "blocked_by" text,
  "created_by" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "product_batches_id_org_uq" UNIQUE ("id", "org_id"),
  CONSTRAINT "product_batches_product_org_fk" FOREIGN KEY ("product_id", "org_id") REFERENCES "products"("id", "org_id") ON DELETE RESTRICT,
  CONSTRAINT "product_batches_variant_org_fk" FOREIGN KEY ("variant_id", "org_id") REFERENCES "product_variants"("id", "org_id"),
  CONSTRAINT "product_batches_dates_check" CHECK ("manufactured_on" IS NULL OR "expires_on" IS NULL OR "expires_on" > "manufactured_on")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "product_batches_lot_uq" ON "product_batches" ("org_id", "product_id", "lot_number");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_batches_expiry_idx" ON "product_batches" ("org_id", "expires_on");--> statement-breakpoint
ALTER TABLE "product_batches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_batches" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "product_batches" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 8. Stock ledger: variant / batch / supplier dimensions (NULL for history).
ALTER TABLE "stock_movements" ADD COLUMN IF NOT EXISTS "variant_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN IF NOT EXISTS "batch_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN IF NOT EXISTS "supplier_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_variant_org_fk" FOREIGN KEY ("variant_id", "org_id") REFERENCES "product_variants"("id", "org_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_batch_org_fk" FOREIGN KEY ("batch_id", "org_id") REFERENCES "product_batches"("id", "org_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_supplier_fk" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_movements_org_product_variant_idx" ON "stock_movements" ("org_id", "product_id", "variant_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_movements_org_batch_idx" ON "stock_movements" ("org_id", "batch_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_movements_org_reference_idx" ON "stock_movements" ("org_id", "reference");--> statement-breakpoint

-- 9. Services (salon): duration, commission, authorised staff.
CREATE TABLE IF NOT EXISTS "product_service_details" (
  "product_id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "duration_minutes" integer CHECK ("duration_minutes" IS NULL OR "duration_minutes" BETWEEN 1 AND 1440),
  "commission_bps" integer CHECK ("commission_bps" IS NULL OR "commission_bps" BETWEEN 0 AND 10000),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "product_service_details_product_org_fk" FOREIGN KEY ("product_id", "org_id") REFERENCES "products"("id", "org_id") ON DELETE CASCADE
);--> statement-breakpoint
ALTER TABLE "product_service_details" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_service_details" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "product_service_details" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "service_staff" (
  "product_id" uuid NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "member_id" text NOT NULL REFERENCES "member"("id") ON DELETE CASCADE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("product_id", "member_id"),
  CONSTRAINT "service_staff_product_org_fk" FOREIGN KEY ("product_id", "org_id") REFERENCES "products"("id", "org_id") ON DELETE CASCADE
);--> statement-breakpoint
ALTER TABLE "service_staff" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "service_staff" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "service_staff" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 10. Recipes / bills of materials (qty in the component's BASE unit).
CREATE TABLE IF NOT EXISTS "recipe_components" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "product_id" uuid NOT NULL,
  "component_product_id" uuid NOT NULL,
  "component_variant_id" uuid,
  "qty_base" integer NOT NULL CHECK ("qty_base" BETWEEN 1 AND 100000000),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "recipe_components_product_org_fk" FOREIGN KEY ("product_id", "org_id") REFERENCES "products"("id", "org_id") ON DELETE CASCADE,
  CONSTRAINT "recipe_components_component_org_fk" FOREIGN KEY ("component_product_id", "org_id") REFERENCES "products"("id", "org_id") ON DELETE RESTRICT,
  CONSTRAINT "recipe_components_variant_org_fk" FOREIGN KEY ("component_variant_id", "org_id") REFERENCES "product_variants"("id", "org_id"),
  CONSTRAINT "recipe_components_not_self_check" CHECK ("product_id" <> "component_product_id")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "recipe_components_uq" ON "recipe_components" ("product_id", "component_product_id", COALESCE("component_variant_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
ALTER TABLE "recipe_components" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "recipe_components" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "recipe_components" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 11. Per-branch price & threshold for a shared catalogue identity.
CREATE TABLE IF NOT EXISTS "branch_product_settings" (
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "branch_id" uuid NOT NULL REFERENCES "branches"("id") ON DELETE CASCADE,
  "product_id" uuid NOT NULL,
  "price_usd_minor" bigint CHECK ("price_usd_minor" IS NULL OR "price_usd_minor" > 0),
  "price_cdf_minor" bigint CHECK ("price_cdf_minor" IS NULL OR "price_cdf_minor" > 0),
  "low_stock_threshold" integer CHECK ("low_stock_threshold" IS NULL OR "low_stock_threshold" >= 0),
  "updated_by" text,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("branch_id", "product_id"),
  CONSTRAINT "branch_product_settings_product_org_fk" FOREIGN KEY ("product_id", "org_id") REFERENCES "products"("id", "org_id") ON DELETE CASCADE
);--> statement-breakpoint
ALTER TABLE "branch_product_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch_product_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "branch_product_settings" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint

-- 12. Price & cost history — APPEND-ONLY (ADR-0004).
CREATE TABLE IF NOT EXISTS "catalog_price_history" (
  "id" uuid PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "product_id" uuid NOT NULL,
  "variant_id" uuid,
  "packaging_id" uuid,
  "branch_id" uuid,
  "field" text NOT NULL CHECK ("field" IN ('price','cost')),
  "currency" "currency" NOT NULL,
  "amount_minor" bigint,
  "changed_by" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "catalog_price_history_product_org_fk" FOREIGN KEY ("product_id", "org_id") REFERENCES "products"("id", "org_id") ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "catalog_price_history_product_idx" ON "catalog_price_history" ("org_id", "product_id", "created_at");--> statement-breakpoint
ALTER TABLE "catalog_price_history" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "catalog_price_history" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "catalog_price_history" AS PERMISSIVE FOR ALL TO public USING ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK ("org_id" = NULLIF(current_setting('app.org_id', true), '')::uuid);--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_catalog_price_history_mutation() RETURNS trigger AS $$
BEGIN
  -- A product hard-delete (allowed only without stock history) cascades here;
  -- that is the only permitted removal path.
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = OLD.product_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'catalog_price_history is append-only (ADR-0004)';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "catalog_price_history_append_only" ON "catalog_price_history";--> statement-breakpoint
CREATE TRIGGER "catalog_price_history_append_only"
  BEFORE UPDATE OR DELETE ON "catalog_price_history"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_catalog_price_history_mutation();--> statement-breakpoint

-- 13. Sale lines: exact decimal quantity, base quantity, packaging, line cost.
ALTER TABLE "sales_items" ADD COLUMN IF NOT EXISTS "qty_decimal" numeric(14,3);--> statement-breakpoint
ALTER TABLE "sales_items" ADD COLUMN IF NOT EXISTS "qty_base" bigint;--> statement-breakpoint
ALTER TABLE "sales_items" ADD COLUMN IF NOT EXISTS "unit_label" text;--> statement-breakpoint
ALTER TABLE "sales_items" ADD COLUMN IF NOT EXISTS "packaging_id" uuid;--> statement-breakpoint
ALTER TABLE "sales_items" ADD COLUMN IF NOT EXISTS "line_cost_minor" bigint;--> statement-breakpoint
ALTER TABLE "sales_items" ADD CONSTRAINT "sales_items_packaging_org_fk" FOREIGN KEY ("packaging_id", "org_id") REFERENCES "product_packagings"("id", "org_id");--> statement-breakpoint

-- 14. Grants: give the new tables to whichever runtime role already writes
-- products (other than the owner) — whatever its name in this environment.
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
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE activities, product_packagings, product_batches, product_service_details, service_staff, recipe_components, branch_product_settings TO %I', r.grantee);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE catalog_price_history TO %I', r.grantee);
  END LOOP;
END $$;
