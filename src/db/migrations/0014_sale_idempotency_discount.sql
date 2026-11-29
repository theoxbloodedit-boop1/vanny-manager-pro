-- ADR-0025 — Fiabilité transactionnelle du POS
-- 1) idempotency_key : anti-doublon. Une vente réentrant avec la même clé
--    (UUID client) renvoie la vente originale au lieu de créer un doublon.
--    Index unique (org_id, idempotency_key). NULL pour les ventes manuelles.
-- 2) discount_minor : remise appliquée sur le total, en minor units (audit).
--    Le montant payé = total_minor - discount_minor.

ALTER TABLE sales
  ADD COLUMN IF NOT EXISTS idempotency_key text,
  ADD COLUMN IF NOT EXISTS discount_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Anti-doublon : une même clé ne peut exister deux fois dans un tenant.
CREATE UNIQUE INDEX IF NOT EXISTS sales_org_idempotency_uq
  ON sales (org_id, idempotency_key);
