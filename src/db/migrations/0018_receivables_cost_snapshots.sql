-- Currency-separated customer balances, auditable partial settlements, and historical cost snapshots.
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS credit_usd_minor bigint NOT NULL DEFAULT 0 CHECK (credit_usd_minor >= 0),
  ADD COLUMN IF NOT EXISTS credit_cdf_minor bigint NOT NULL DEFAULT 0 CHECK (credit_cdf_minor >= 0);

ALTER TABLE sales_items
  ADD COLUMN IF NOT EXISTS unit_cost_minor bigint,
  ADD COLUMN IF NOT EXISTS cost_currency text CHECK (cost_currency IS NULL OR cost_currency IN ('USD', 'CDF'));

CREATE UNIQUE INDEX IF NOT EXISTS customers_id_org_uq ON customers(id, org_id);
CREATE UNIQUE INDEX IF NOT EXISTS sales_id_org_uq ON sales(id, org_id);

CREATE TABLE IF NOT EXISTS receivable_payments (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  sale_id uuid NOT NULL,
  currency currency NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  payment_method text NOT NULL CHECK (payment_method IN ('cash', 'card', 'transfer')),
  cash_session_id uuid,
  idempotency_key text NOT NULL,
  received_by text NOT NULL REFERENCES "user"(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT receivable_payments_org_idempotency_uq UNIQUE (org_id, idempotency_key),
  CONSTRAINT receivable_payments_customer_org_fk FOREIGN KEY (customer_id, org_id) REFERENCES customers(id, org_id) ON DELETE RESTRICT,
  CONSTRAINT receivable_payments_sale_org_fk FOREIGN KEY (sale_id, org_id) REFERENCES sales(id, org_id) ON DELETE RESTRICT,
  CONSTRAINT receivable_payments_cash_method_check CHECK ((payment_method = 'cash') = (cash_session_id IS NOT NULL))
);
ALTER TABLE receivable_payments ADD CONSTRAINT receivable_payments_cash_session_org_fk
  FOREIGN KEY (cash_session_id, org_id) REFERENCES cash_sessions(id, org_id);
CREATE INDEX IF NOT EXISTS receivable_payments_sale_idx ON receivable_payments(org_id, sale_id, created_at);
CREATE INDEX IF NOT EXISTS receivable_payments_customer_idx ON receivable_payments(org_id, customer_id, created_at);
ALTER TABLE receivable_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY receivable_payments_tenant ON receivable_payments
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid);

-- Enforce invoice matching and prevent an overpayment even below the service layer.
CREATE OR REPLACE FUNCTION validate_receivable_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sale_row record;
  paid_minor bigint;
  session_row record;
BEGIN
  SELECT customer_id, currency, payment_method, status, total_minor, discount_minor, branch_id
    INTO sale_row FROM sales WHERE id = NEW.sale_id AND org_id = NEW.org_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receivable payment sale does not exist';
  END IF;
  IF sale_row.customer_id IS DISTINCT FROM NEW.customer_id
     OR sale_row.payment_method <> 'credit' OR sale_row.status <> 'completed'
     OR sale_row.currency <> NEW.currency::text THEN
    RAISE EXCEPTION 'receivable payment does not match an open credit sale';
  END IF;
  SELECT COALESCE(sum(amount_minor), 0) INTO paid_minor
    FROM receivable_payments WHERE org_id = NEW.org_id AND sale_id = NEW.sale_id;
  IF NEW.amount_minor > sale_row.total_minor - sale_row.discount_minor - paid_minor THEN
    RAISE EXCEPTION 'receivable overpayment';
  END IF;
  IF NEW.payment_method = 'cash' THEN
    SELECT branch_id, currency, status INTO session_row FROM cash_sessions
      WHERE id = NEW.cash_session_id AND org_id = NEW.org_id;
    IF NOT FOUND OR session_row.branch_id <> sale_row.branch_id
       OR session_row.currency::text <> NEW.currency::text OR session_row.status <> 'open' THEN
      RAISE EXCEPTION 'cash session does not match receivable payment';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER receivable_payments_validate BEFORE INSERT ON receivable_payments
  FOR EACH ROW EXECUTE FUNCTION validate_receivable_payment();

CREATE OR REPLACE FUNCTION prevent_receivable_payment_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'receivable_payments is append-only';
END;
$$;
CREATE TRIGGER receivable_payments_append_only BEFORE UPDATE OR DELETE ON receivable_payments
  FOR EACH ROW EXECUTE FUNCTION prevent_receivable_payment_mutation();
