# Runbook — propriétaires ni vérifiés ni approuvés (audit F1)

## Contexte
Avant le correctif F1, l'endpoint brut Better Auth `POST /api/auth/organization/create`
permettait à **n'importe quel compte connecté** de créer une organisation et d'en devenir
`owner`, y compris une inscription WhatsApp encore « inerte » en attente d'approbation.
Comme les owners sont exemptés du contrôle d'approbation dans `authorize()`, ces
organisations étaient pleinement utilisables.

Le correctif ferme la porte (`allowUserToCreateOrganization` → vérifié **ou** approuvé).
Il **ne retire pas** l'exemption des owners : des propriétaires légitimes créés avant les
contrôles serveur (contrôle d'onboarding autrefois côté client uniquement, envoi d'email
désactivé par défaut) peuvent être ni vérifiés ni approuvés. Un déploiement ne doit pas
les bloquer.

## 1. Lister les cas à examiner (lecture seule)
À exécuter avec le rôle de migration (`DIRECT_URL`), qui n'est pas soumis à la RLS :

```sql
SELECT o.id            AS org_id,
       o.name          AS organisation,
       o.created_at    AS org_creee_le,
       u.id            AS user_id,
       u.name          AS proprietaire,
       u.email,
       u.phone,
       u.created_at    AS compte_cree_le,
       (SELECT count(*) FROM member m2 WHERE m2.organization_id = o.id) AS nb_membres,
       (SELECT count(*) FROM sales s WHERE s.org_id = o.id)             AS nb_ventes
FROM member m
JOIN "user" u        ON u.id = m.user_id
JOIN organizations o ON o.id = m.organization_id
WHERE m.role LIKE '%owner%'
  AND u.email_verified = false
  AND u.manually_approved = false
ORDER BY o.created_at DESC;
```

## 2. Décider, cas par cas
- **Client légitime** (ventes réelles, contact connu) → l'approuver par le flux audité
  existant (console opérateur `/operator`, ou `scripts/manual-approval.mts`). Il
  devient alors « approuvé » et n'a plus besoin de l'exemption.
- **Création abusive** (compte inconnu, numéro jamais validé, aucune activité réelle) →
  le traiter selon votre procédure (suspension de l'organisation, suppression).

## 3. Plus tard (optionnel)
Quand la requête ci-dessus ne renvoie plus aucune ligne, l'exemption des owners dans
`ensureApprovalInEffect()` (`src/server/rbac/authorize.ts`) peut être retirée sans
risque, ce qui ajoute une défense en profondeur. Faites-le dans une PR séparée, avec un
test.
