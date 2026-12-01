-- ADR — TABLEAU DE BORD VENDEUR : objectifs commerciaux et performance individuelle.
--
-- La table `member` porte désormais `seller_goal_minor` : l'objectif de chiffre
-- d'affaires individuel du vendeur (montant en minor units, la devise de la
-- caisse où il opère). 0 = aucun objectif défini. Le propriétaire/admin le
-- fixe ; le tableau de bord vendeur affiche le taux de réalisation.
--
-- C'est un objectif de CA (chiffre d'affaires), jamais un bénéfice : le
-- prompt exige de ne jamais confondre CA, marge, charges et bénéfice.

ALTER TABLE member
  ADD COLUMN IF NOT EXISTS seller_goal_minor bigint NOT NULL DEFAULT 0;
