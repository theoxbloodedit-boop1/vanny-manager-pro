-- Variantes, promotions, promotion snapshots and cash-session lifecycle support.
CREATE TABLE IF NOT EXISTS product_variants (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  name text NOT NULL,
  sku text,
  barcode text,
  price_usd_minor bigint,
  price_cdf_minor bigint,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_variants_product_org_fk FOREIGN KEY (product_id, org_id)
    REFERENCES products(id, org_id) ON DELETE CASCADE,
  CONSTRAINT product_variants_id_org_uq UNIQUE (id, org_id),
  CONSTRAINT product_variants_price_check CHECK (price_usd_minor IS NULL OR price_usd_minor > 0),
  CONSTRAINT product_variants_price_cdf_check CHECK (price_cdf_minor IS NULL OR price_cdf_minor > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS product_variants_org_sku_uq ON product_variants(org_id, sku);
CREATE INDEX IF NOT EXISTS product_variants_product_idx ON product_variants(product_id);
ALTER TABLE product_variants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON product_variants USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE sales ADD COLUMN IF NOT EXISTS promotion_id uuid;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS promotion_name text;
ALTER TABLE cash_sessions ADD CONSTRAINT cash_sessions_id_org_uq UNIQUE (id, org_id);
ALTER TABLE sales ADD COLUMN IF NOT EXISTS cash_session_id uuid;
ALTER TABLE sales ADD CONSTRAINT sales_cash_session_org_fk FOREIGN KEY (cash_session_id, org_id) REFERENCES cash_sessions(id, org_id);
ALTER TABLE sales_items ADD COLUMN IF NOT EXISTS variant_id uuid;
ALTER TABLE sales_items DROP CONSTRAINT IF EXISTS sales_items_variant_id_fkey;
ALTER TABLE sales_items ADD CONSTRAINT sales_items_variant_org_fk FOREIGN KEY (variant_id, org_id) REFERENCES product_variants(id, org_id);

CREATE TABLE IF NOT EXISTS promotions (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('percent','fixed')),
  currency currency,
  value integer NOT NULL CHECK (value > 0 AND (kind <> 'percent' OR value <= 100)),
  product_id uuid,
  starts_at timestamptz,
  ends_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at),
  CHECK ((kind = 'percent' AND currency IS NULL) OR (kind = 'fixed' AND currency IS NOT NULL)),
  CONSTRAINT promotions_product_org_fk FOREIGN KEY (product_id, org_id) REFERENCES products(id, org_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS promotions_org_active_idx ON promotions(org_id, is_active);
ALTER TABLE promotions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON promotions USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid) WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

-- The tenant activity journal is genuinely append-only (including owner sessions).
CREATE OR REPLACE FUNCTION prevent_activity_log_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Permit tenant-wide cascade deletion while blocking direct tampering.
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'activity_log is append-only';
END;
$$;
DROP TRIGGER IF EXISTS activity_log_append_only ON activity_log;
CREATE TRIGGER activity_log_append_only BEFORE UPDATE OR DELETE ON activity_log
  FOR EACH ROW EXECUTE FUNCTION prevent_activity_log_mutation();
