# Rapport d'implémentation — Multi-succursales · Activités · Personnel multi-affectations

Branche locale : `feat/multi-branch-staff` (rien n'est poussé, commité ni déployé).
Spécification : `docs/SPECIFICATION-MULTI-BRANCH-ACTIVITY-STAFF.md`.

## 0. Résumé

| Point | État |
|---|---|
| Rapports en panne `PG-42501` | **Cause trouvée et reproduite**, corrigée dans le code + réparée dans le SQL à coller |
| Succursale = lieu avec activité, code, monnaies, gérant | Fait |
| Une personne = un compte, un rôle **par succursale** | Fait (affectations) |
| Droits évalués sur l'affectation de la succursale visée | Fait, **côté serveur** |
| Suspension d'une affectation (effet immédiat) + historique immuable | Fait |
| Transferts en 2 étapes (en route → reçu / annulé), anti-double | Fait |
| Écran Owner « Gestionnaire des succursales et du personnel » | Fait |
| Command Center (une carte par succursale, USD / CDF séparés) | Fait |
| Caisse/POS : choix de la succursale avec le rôle, mémorisé | Fait |
| 14 scénarios d'acceptation + extras sécurité | **17/17 tests verts** |
| Suite complète | **447/447** (430 avant + 17), `tsc` OK, `eslint` OK, `build` OK, gitleaks OK |

## 1. Rapports — `PG-42501 · 2UW1XX`

**Cause.** Le tableau de bord Rapports calculait la valeur du stock via la **vue** `branch_stock`. C'est le seul écran qui lit cette vue (l'écran Stock calcule directement depuis `stock_movements`). En production, le rôle de l'application n'a probablement pas le droit de lire cette vue. Les deux diagnostics précédents ne regardaient que les **tables** (`pg_tables`) et jamais les vues : c'est pour cela qu'ils ne l'avaient pas vu.

**Preuve.** Sur une base de test, le droit sur la vue est retiré, puis on ouvre Rapports. On obtient exactement `PG-42501` sans nom d'objet, la même forme que la capture. L'ancien code ne savait pas extraire « permission denied for **view** branch_stock » (sans guillemets).

**Correction (sans action en production obligatoire).**
- `reports.ts` calcule la même valeur directement depuis `stock_movements`, une table toujours autorisée.
- `http.ts` met désormais le nom de l'objet dans la référence (`PG-42501 branch_stock · XXXX`).
- Le test de non-régression retire le droit sur la vue, puis vérifie que Rapports fonctionne.
- Le SQL à coller rend aussi le droit de lecture sur la vue, pour réparer l'ancien code.

## 2. Modèle de données — migration `0024_multi_branch_staff.sql` (100 % additive)

| Objet | Changement |
|---|---|
| `branches` | + `code` (unique par entreprise, insensible à la casse), `primary_activity_id`, `allowed_currencies` (USD/CDF, au moins une), `manager_user_id`, `updated_at` |
| `branch_activities` (nouvelle) | activités vendues dans une succursale. **Aucune ligne = tout le catalogue** (comportement d'avant) |
| `branch_access` (= l'**affectation**) | + `role` (NULL = rôle principal, donc toutes les anciennes lignes restent valides), `job_title`, `permission_grants`, `permission_denies`, `status` (active/suspended), `updated_by`, `updated_at` |
| `branch_access_history` (nouvelle) | historique **immuable** (trigger : UPDATE et DELETE interdits) |
| `stock_transfers` + `stock_transfer_items` (nouvelles) | transfert en 2 étapes, `idempotency_key` unique par entreprise |

- Toutes les nouvelles tables sont en RLS FORCE avec la politique `tenant_isolation` (ADR-0019). Les droits sont accordés au rôle applicatif détecté automatiquement.
- Les mouvements de stock restent dans `stock_movements`, qui est append-only : `transfer_out` à l'expédition, `transfer_in` à la réception, `transfer_in` de retour en cas d'annulation.

## 3. Règles d'autorisation (`src/server/rbac/authorize.ts`)

1. **Owner** : tout, partout. **Admin** : toute l'entreprise.
2. Pour les autres, dès qu'une **succursale est visée** (quelle que soit la permission) :
   - il faut une **affectation**, et elle doit être **active** :
     - pas d'affectation → `NO_BRANCH_ACCESS` ;
     - affectation suspendue → `BRANCH_ACCESS_SUSPENDED`, avec effet immédiat ;
   - droits effectifs = rôle de l'affectation (ou rôle principal) → ajustements de la personne (0023) → ajustements de l'affectation.
   - Seuls les droits « délégables » bougent : un rôle de Gérant ne s'étend **jamais** à une autre succursale.
3. **Lectures consolidées** (`authorizeBranchScope`), utilisées par les rapports, le stock, les mouvements, les dépenses, les transferts et le Command Center :
   - Owner/Admin voient toute l'entreprise ;
   - les autres voient **seulement** les succursales où leur affectation donne ce droit.
4. **Compatibilité** : un membre **sans aucune affectation** (ancien compte, par ex. un comptable) garde ses droits de **lecture** au niveau de l'entreprise. Les actions de succursale (vendre, caisse, stock, dépenses) exigent toujours une affectation active.
5. Une suspension de la **personne** (0023) bloque toutes ses succursales.

**Failles corrigées en passant :**
- `listBranches` renvoyait toutes les succursales à n'importe quel membre. Maintenant, un employé ne voit que les siennes, avec son rôle.
- Annuler, rembourser, encaisser un crédit, remise, crédit, prix modifié : vérifiés sur la **succursale de la vente**, et non plus sur le rôle principal.
- Supprimer une succursale effaçait ses ventes en cascade. Maintenant, la suppression est refusée s'il existe un historique (ventes, stock, caisse ou transferts) : **on désactive**. Une succursale vide reste supprimable.
- **Dépenses** : avant, un Gérant ou un Caissier recevait toujours un refus (403). L'écran n'envoyait pas de succursale.
  - Le formulaire a maintenant un choix « Succursale ». « 🏢 Toute l'entreprise » n'est proposé qu'à l'Owner et à l'Admin.
  - La liste indique la succursale de chaque dépense.
  - Un Gérant ne voit que les dépenses de ses succursales.
- Un identifiant de succursale malformé dans l'URL donne un 403 propre, plus jamais un 500.

## 4. Services et API

| API | Rôle |
|---|---|
| `GET/POST/PATCH /api/branches` | liste filtrée par personne ; création avec activité (existante ou nouvelle, dont le secteur crée les catégories), code, monnaies, gérant (qui reçoit une affectation « Gérant ») |
| `DELETE /api/branches/[id]` | uniquement si la succursale n'a pas d'historique (sinon 409 `BRANCH_HAS_HISTORY`) |
| `POST /api/branches/access` | ancien contrat `{branchId,userId}` conservé, maintenant tracé dans l'historique |
| `GET/POST/PATCH /api/branches/staff` | annuaire personnes × succursales ; créer ou modifier une affectation ; suspendre ou réactiver |
| `GET /api/branches/staff/history` | historique immuable |
| `GET /api/branches/command-center` | cartes par succursale (ventes du jour et du mois, USD/CDF séparés, caisses ouvertes, personnel, crédits, transferts) dans le fuseau de l'entreprise |
| `GET/POST/PATCH /api/stock/transfers` | expédier, recevoir, annuler (la réception est permise avec le droit transfert **ou** ajustement à destination : un Gérant reçoit chez lui) |
| `POST /api/stock/transfer` | ancien transfert immédiat **conservé** (compatibilité) |

## 5. Interface (pensée pour des utilisateurs peu à l'aise avec le téléphone)

- **Admin → Succursales et personnel** :
  - cartes avec emoji de métier, code, activités et monnaies ;
  - boutons Modifier, Désactiver ou Réactiver, et Supprimer ;
  - formulaire « Nouvelle » avec de grandes tuiles de métier (👕 🍺 💊 💇 🛒) ;
  - **Gestionnaire du personnel** : on touche un employé et on voit chaque succursale avec Donner accès / Changer / Suspendre / Retirer. Les droits à la carte s'appliquent à cette succursale seulement. L'historique est en bas.
- **Vue d'ensemble** : Command Center « Toutes vos succursales », visible dès qu'il y a plus d'une succursale.
- **Caisse** :
  - grands boutons de succursale avec « Vous êtes : Gérant / Caissier / Vendeur » ;
  - les succursales suspendues ou désactivées sont masquées ;
  - le dernier choix est mémorisé sur le téléphone ;
  - changer de succursale recharge les données.
  - La caisse n'est jamais crue sur parole : le serveur revérifie chaque vente.
- **Stock** : bouton « Envoyer » (étape 1). La liste « Transferts » affiche En route / Reçu / Annulé, avec les boutons « ✓ Reçu » et « Annuler ».

Vérifié dans le navigateur sur des données de démo : Command Center, Succursales, Gestionnaire du personnel, et caisse de Patrick (3 succursales, 3 rôles, l'Alimentation est invisible).

## 6. Tests (`tests/integration/multi-branch-staff.test.ts`, vrai PostgreSQL, droits identiques à la production)

| # | Scénario | Résultat |
|---|---|---|
| 1 | 4 succursales d'activités différentes, catégories créées, aucune nouvelle entreprise, code unique (même en minuscules) | ✅ |
| 2 | Stock indépendant par succursale | ✅ |
| 3-5 | Patrick : 1 compte, 1 membre, 3 affectations, 3 rôles | ✅ |
| 6 | Droits différents selon la succursale (ajuster, caisse, rapports, accès) | ✅ |
| 7 | Le Gérant du bar ne peut ni modifier ni affecter ailleurs, ni annuler une vente de la pharmacie (mais le peut au bar) | ✅ |
| 8 | Le Vendeur ne touche pas au stock ; droit à la carte limité à UNE affectation ; droit non délégable refusé | ✅ |
| 9 | Transfert tracé : en route, double clic sans effet, réception, pas de 2e réception, annulation avec retour, stock insuffisant refusé, journal intouchable | ✅ |
| 10 | Une vente au bar ne touche que le bar | ✅ |
| 11 | Rapports consolidés de l'Owner, USD et CDF séparés, Command Center | ✅ |
| 12 | Autre entreprise : rien n'est visible ni modifiable ; `branch_id` falsifié refusé ; id malformé donne 403 | ✅ |
| 13 | Suspension d'une affectation (immédiate, les autres continuent), réactivation, suspension de la personne, historique immuable | ✅ |
| 14 | Anciennes invitations (rôle hérité) et ancien contrat d'accès fonctionnent ; l'Owner va partout | ✅ |
| + | Rapports sans droit sur la vue `branch_stock` ; suppression refusée si historique ; dépenses par succursale (Gérant : oui chez lui, non ailleurs, non « société ») ; mouvements filtrés | ✅ |

## 7. Mise en production — ordre OBLIGATOIRE

1. ✅ **FAIT le 5 déc. 2026, 11:25** : `MIGRATION-0024-a-coller-dans-Neon.sql` collé dans Neon (production), « Statement executed successfully ». Contrôle : `VERIFICATION-0024-Neon.sql`.
   - Le fichier est validé deux fois de suite sur la base de test (relançable sans danger).
2. **Ensuite seulement** : commit, push, PR, puis fusion. Le nouveau code lit les nouvelles colonnes : sans l'étape 1, il échouerait avec `PG-42703`.
3. L'ancien code fonctionne avec la base migrée : l'étape 1 seule ne casse rien.

## 8. Risques restants / suite

- **Pas encore vérifié à l'écran** : la liste des transferts et le bouton « ✓ Reçu » dans Stock. L'API est couverte par les tests.
- Vérifié dans le code : le serveur accepte bien l'activité principale et le gérant ; le bouton « Voir les rapports » ouvre l'onglet Rapports.
- **Pas encore vu à l'écran** : le nouveau choix de succursale dans Dépenses (couvert par les tests serveur).
- Un employé ne voit dans « Vers » (transfert) que ses propres succursales. L'Owner les voit toutes. À ajouter : une liste « destinations » plus large pour les gestionnaires de stock.
- Les rôles par succursale ne sont pas encore choisis **dans l'invitation**. Aujourd'hui on invite, puis on affecte dans le Gestionnaire.
- Pas de réservation de stock (hors périmètre, comme prévu).
- Le catalogue (produits, catégories) reste au niveau de l'entreprise : le rôle principal décide qui crée des produits.
- `docs/NEON-SETUP.md` est obsolète (`vanny_app` au lieu de `vanny_tenant_app`).
