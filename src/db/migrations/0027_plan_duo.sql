-- 0027 — Pricing: three paid plans by number of activities.
--   pro        → « Solo »     : 1 activité,  5 $/mois
--   duo (NEW)  → « Duo »      : 2 activités, 10 $/mois
--   enterprise → « Illimité » : sans limite, 25 $/mois
-- Additive only: one new value in the plan enum. Prices live in the code
-- defaults / console settings, not in the schema.
ALTER TYPE "public"."subscription_plan" ADD VALUE IF NOT EXISTS 'duo' BEFORE 'enterprise';
