# SPÉCIFICATION — Multi-succursales, activités et personnel multi-affectations

*VANNY MANAGER PRO — 5 décembre 2026 — migration 0024 (additive)*

## 0. Trois notions à ne jamais confondre

| Notion | Ce que c'est | Table |
|---|---|---|
| **Entreprise** (tenant) | Appartient au propriétaire. Toutes les données sont cloisonnées par `org_id` (RLS FORCE). | `organizations` |
| **Succursale** | Unité physique ou commerciale : une activité principale, son stock, sa caisse, son personnel. | `branches` |
| **Activité** | CE QUE l'on vend (métier). Elle décide des formulaires, catégories, unités, variantes et lots. | `activities` (+ `branch_activities`) |
| **Affectation** | Autorisation donnée à UN compte de travailler dans UNE succursale, avec un rôle précis. | `branch_access` (étendue) |

Il y a **un seul compte par personne**, avec **un seul `member` par entreprise** (rôle « principal »), et **N affectations**, une par succursale.

## 1. Architecture actuelle (audit, état de `main` = 8c9b6f0)

| Élément | Constat | Verdict |
|---|---|---|
| Entreprise | `organizations`. Un owner par entreprise via `member.role`. | ✅ conservé |
| Succursales | `branches` (nom, adresse, téléphone, `is_active`). | ⚠️ pas de code, pas d'activité, pas de devises, pas de responsable |
| Activités | `activities` au niveau entreprise (0022). Les produits portent `activity_id`. | ⚠️ aucun lien activité ↔ succursale |
| Stock | `branch_stock` + `stock_movements` par succursale (append-only). Variantes et lots par succursale (0022). | ✅ déjà indépendant |
| Transferts | `transferStock` : sortie et entrée **dans le même instant**, référence `TRF-…`, stock verrouillé. | ⚠️ pas d'étape expédition → réception, pas d'anti-doublon |
| Personnel | `member.role` unique pour toute l'entreprise. `branch_access` (user × branch) **sans rôle**. `member_controls` (0023) : statut et droits individuels globaux. | ❌ impossible d'être Gérant au Bar et Caissier à la Pharmacie |
| Autorisation | `authorize()` : rôle global. `branch_access` est exigé uniquement pour 7 permissions « BRANCH_SCOPED ». | ⚠️ un gérant voit les rapports et le stock de **toutes** les succursales |
| Liste des succursales | `GET /api/branches` renvoie toutes les succursales à tout membre. | ⚠️ fuite de noms ; aucun rôle par succursale côté employé |
| Suppression d'une succursale | `DELETE` : les **ventes partent en cascade**. | ❌ contraire à « ne jamais casser l'historique » |
| Rôle runtime production | `vanny_tenant_app` : aucun droit sur les tables d'identité et de plateforme. | ✅ parité reproduite dans les tests (`pg-harness`) |

## 2. Architecture cible

```
ENTREPRISE (organizations, RLS)
 ├── OWNER (member.role = owner) — contrôle total, jamais limitable
 ├── ACTIVITÉS (activities) — moteur multi-activités 0022 inchangé
 └── SUCCURSALES (branches)
       ├── code unique, statut, devises autorisées, responsable
       ├── activité principale (+ activités secondaires : branch_activities)
       ├── stock indépendant (branch_stock, stock_movements — inchangés)
       ├── transferts en 2 étapes (stock_transfers)
       ├── caisses (cash_registers — créée automatiquement à la 1re ouverture)
       └── PERSONNEL : affectations (branch_access + rôle, fonction,
           droits, statut) + historique immuable (branch_access_history)
```

## 3. Modèle de données — migration 0024 (100 % additive)

Rien n'est supprimé, aucune donnée n'est réécrite, aucun identifiant ne change.

1. **`branches`** — nouvelles colonnes :
   - `code` : unique par entreprise, sans tenir compte des majuscules ; facultatif pour les succursales existantes ;
   - `primary_activity_id` : FK vers `activities`, `ON DELETE SET NULL` ;
   - `allowed_currencies text[]` : par défaut `{USD,CDF}`, avec CHECK ⊂ {USD, CDF} et non vide ;
   - `manager_user_id` ;
   - `updated_at`.
2. **`branch_activities`** (nouvelle, RLS FORCE) : `branch_id`, `activity_id`, unique. Les activités vendues dans une succursale.
   - Si une succursale n'a aucune ligne, elle vend tout le catalogue, comme aujourd'hui (compatibilité).
3. **`branch_access`** — nouvelles colonnes (affectation) :
   - `role` : NULL = hérite du rôle principal (comportement actuel, aucune perte) ;
   - `job_title` : la « fonction » en texte libre ;
   - `permission_grants text[]`, `permission_denies text[]` : droits par affectation, uniquement parmi les droits délégables ;
   - `status` : `active` | `suspended` ;
   - `updated_by`, `updated_at`.
4. **`branch_access_history`** (nouvelle, RLS FORCE, **append-only** par trigger) : qui a été affecté, modifié, suspendu ou retiré, où, quand, par qui.
5. **`stock_transfers`** + **`stock_transfer_items`** (nouvelles, RLS FORCE) :
   - statut `in_transit` | `received` | `cancelled` ;
   - expéditeur et date, réceptionnaire et date ;
   - `idempotency_key` unique par entreprise (anti-double opération).
   - Les mouvements restent dans `stock_movements` (append-only, inchangé) : `transfer_out` à l'expédition, `transfer_in` à la réception, retour `transfer_in` à la source en cas d'annulation.

Le droit d'accès est accordé au rôle runtime (`vanny_tenant_app`) **par un bloc DO**, comme 0020 à 0023.

## 4. Permissions — évaluation par affectation

- **Owner** : toutes les permissions, dans toutes les succursales. Ne peut jamais être limité ni suspendu.
- **Admin** : ce qu'autorise le rôle Admin, dans toute l'entreprise.
- **Autres rôles** (manager « Gérant », cashier, seller, stock_manager, accountant) :
  - **avec une succursale dans la requête** : il faut une affectation **active** dans CETTE succursale, sinon refus 403 `NO_BRANCH_ACCESS` ou `BRANCH_ACCESS_SUSPENDED`.
    - Rôle effectif = `affectation.role` s'il est renseigné, sinon le rôle principal.
    - Droits = droits du rôle effectif, puis droits individuels globaux (0023), puis droits de l'affectation.
  - **sans succursale** : rôle principal (comportement actuel).
  - **lectures consolidées** (rapports, stock, mouvements) sans succursale : le résultat est **limité aux succursales où l'affectation donne ce droit**. Avant, un gérant voyait toute l'entreprise.
- Le rôle « Gérant » d'une succursale **ne s'applique jamais** aux autres.
- Un employé suspendu (0023) perd tout, partout. Une affectation suspendue fait perdre uniquement cette succursale. L'effet est immédiat, car l'autorisation est relue à chaque requête.

Les rôles affichés ont des noms en français : Gérant (manager), Caissier, Vendeur, Gestionnaire de stock, Comptable, Administrateur.

Le profil « Responsable d'activité » = rôle Gérant affecté aux succursales de cette activité, avec la fonction « Responsable d'activité ».

## 5. Parcours UX

1. **Créer une succursale** (Owner, page Succursales) :
   - champs : nom, code, activité (une activité existante ou un nouveau métier parmi les 5 ; le métier crée ses catégories automatiquement), adresse, téléphone, responsable, devises, statut ;
   - la création **ne crée ni entreprise ni compte** ;
   - le responsable reçoit une affectation « Gérant » dans cette succursale uniquement.
2. **Gestionnaire du personnel** (Owner) :
   - choisir un employé → toutes les succursales s'affichent ;
   - pour chacune : interrupteur Affecté, rôle, fonction, Actif/Suspendu, droits en plus ou en moins ;
   - historique en bas.
3. **Succursale fermée** : le bouton « Supprimer » est remplacé par « Désactiver ». La suppression n'est possible que si la succursale n'a **aucun historique** (ventes, mouvements, caisses).
4. **Employé** :
   - le POS ne liste que SES succursales, avec son rôle (« Bar — Gérant ») ;
   - la succursale active est mémorisée ;
   - changer de succursale vide le contexte (panier bloqué, données rechargées).
5. **Owner Command Center** (Vue d'ensemble) :
   - une carte par succursale : activité, CA du jour et du mois en USD et CDF séparés, valeur du stock, ruptures, caisses ouvertes, créances, personnel, transferts en transit ;
   - « Voir le détail » ouvre les rapports filtrés.
6. **Transferts** :
   - « Expédier » → en transit → la succursale destinataire « Réceptionne » ;
   - annulation possible tant que ce n'est pas reçu (le stock revient à la source).

## 6. Sécurité

Tout est vérifié côté serveur :
- RLS par entreprise sur chaque nouvelle table ;
- affectation exigée pour tout `branchId` fourni par un non-Owner/Admin ;
- `branch_id` et `tenant_id` manipulés → 403 ou 404, sans fuite ;
- masquer un bouton n'est jamais une protection.

## 7. Tests (fichier `tests/integration/multi-branch-staff.test.ts`)

Les 14 scénarios de la demande, plus :
- la suppression d'une succursale avec historique est refusée ;
- l'idempotence du transfert ;
- `GET /api/branches` côté employé.

Toute la suite tourne avec les **droits de production reproduits**.

## 8. Hors périmètre (étapes suivantes)

- Réservations de stock : aucune réservation réelle n'existe, donc rien n'est simulé.
- Invitations avec un rôle différent par succursale dès l'envoi : aujourd'hui, l'invitation donne le rôle principal, puis l'Owner ajuste par succursale.
- Rôles 100 % personnalisés (nom libre) : on utilise rôles + fonction + droits délégables.
