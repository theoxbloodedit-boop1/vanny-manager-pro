# Spécification — Catalogue multi-activités (UX + moteur de données)

> Statut : **proposition + implémentation v1 sur la branche locale `feat/multi-activity-catalog`**
> (rien n'est commité, poussé, migré en production ni déployé sans accord explicite du propriétaire).
> Date : 2026-12-04. Base : `main` @ b406a28.

Respecte les ADR existants :
- **ADR-0004** : les registres sont append-only ; on corrige par un nouveau document.
- **ADR-0005** : USD et CDF restent indépendants ; on ne convertit jamais l'un en l'autre.
- **ADR-0009** : un tronc commun + des extensions ; le chemin de vente partagé ne contient aucun « if secteur » ; pas de fausse promesse de fonctionnalité.
- **ADR-0018** : le stock est un registre ; `branch_stock` est une vue ; le stock négatif est interdit.

---

## 1. Audit de l'existant (état au 2026-12-04)

### 1.1 Ce qui fonctionne et qu'on garde tel quel

| Élément | État | Décision |
|---|---|---|
| `products` + `product_prices` (USD/CDF indépendants, ≥ 1 prix) | Solide, testé | **Conservé.** On ajoute des colonnes, on n'en supprime aucune. |
| `stock_movements`, append-only (trigger DB + test grep) | Solide | **Conservé.** Colonnes ajoutées : `variant_id`, `batch_id`, `supplier_id`. Nouveaux types : `loss`, `breakage`, `expiry`, `consumption`. |
| `branch_stock` (vue `security_invoker`) | Solide | **Inchangée.** Elle donne le total par produit et par succursale. |
| RLS FORCE + `withTenantDb` + `authorize()` | Solide | Toute nouvelle table suit le même schéma : RLS, policy `tenant_isolation` et FORCE. |
| Vente idempotente, file hors-ligne, verrou advisory par produit | Solide | Conservé. Le payload de vente reste rétro-compatible. |
| Variantes (`product_variants`) avec prix optionnels | Partiel | Étendues : attributs structurés, coût, seuil et **stock par variante** (en mode « variantes »). |
| Rôles : le vendeur n'a que `products.view` et `inventory.view` | Correct | Conservé. Toutes les nouvelles routes passent par `authorize()`. |

### 1.2 Lacunes constatées

1. **Pas de notion d'activité.**
   - `organizations.business_sector` est une valeur unique par organisation.
   - Les catégories ne sont rattachées à aucune activité.
   - Il est impossible d'avoir « Boutique + Bar » dans la même entreprise.
2. **Le secteur Alimentation/Épicerie n'existe pas** dans l'enum `business_sector`.
3. **Stock par variante impossible.**
   - `stock_movements` n'a pas de `variant_id`.
   - Vendre « Taille M » diminue le stock du modèle entier.
4. **Quantités entières seulement** (`qty_delta integer`, `sales_items.qty integer`).
   - Impossible de vendre 1,5 kg ou de convertir un casier en bouteilles.
   - Le champ `unit` est un texte libre sans conversion.
5. **Lots et péremption absents.**
   - `track_expiry` et `batch_required` sont des drapeaux réservés, jamais utilisés.
   - Pas de FEFO, pas de blocage des lots périmés.
6. **Pas de recettes** : vendre un plat ne consomme aucun ingrédient.
7. **Services salon.**
   - Un service vendu au POS avec `productId` est **rejeté** (`409 SERVICE_NO_STOCK` dans `createSale`).
   - Il n'y a ni durée, ni commission, ni personnel autorisé.
8. **Codes-barres non uniques.**
   - La colonne n'est qu'indexée.
   - Le même code peut être attribué à deux articles.
9. **Pas d'historique** des prix et des coûts.
10. **Pas de réception fournisseur.**
    - L'« achat » est un mouvement isolé, sans fournisseur, sans coût et sans lot.
11. **Pas de prix ni de seuil par succursale.**
12. **Annulation et remboursement imprécis.**
    - La remise en stock se fait par produit, à partir de `sales_items`.
    - La variante et le lot sont perdus.
13. **Formulaire unique « produit ».**
    - Les mêmes 12 champs s'affichent pour tous les métiers.
    - Les attributs métier (taille, dosage…) n'existent pas.

---

## 2. Principes de conception

1. **Additif uniquement.**
   - Aucune table ni colonne supprimée, aucune donnée effacée.
   - Les anciens produits ont `activity_id = NULL`, `item_type = 'simple'` et `unit_factor = 1`. Ils se comportent **exactement** comme avant.
2. **Un seul moteur de catalogue, des formulaires spécialisés.**
   - Les modèles de secteur sont du **code typé** (`src/lib/catalog-templates.ts`) : champs, aides, unités, catégories par défaut.
   - Le serveur valide les attributs contre le modèle de l'activité.
3. **Les données critiques ne vivent jamais dans du JSON libre.**
   - Sont en colonnes typées avec contraintes : lots, péremptions, quantités, conversions, variantes, prix, coûts, recettes, durées et commissions.
   - Seuls les **attributs descriptifs** vont dans `attributes jsonb` : marque, modèle, matière, dosage, laboratoire, volume… Ils sont validés côté serveur (type, longueur, obligatoire, liste d'options).
4. **Quantités exactes sans flottants : l'unité de base entière.**
   - Chaque article stocke son stock en **unité de base** entière : pièce, bouteille, gramme, millilitre.
   - L'unité de vente vaut `unit_factor` unités de base (kg = 1000 g).
   - Un conditionnement vaut `factor` unités de base (casier = 20 bouteilles, sac 50 kg = 50 000 g).
   - Toute conversion est une multiplication d'entiers, donc **exacte**.
   - Une quantité est acceptée seulement si `qty × facteur` est un entier : 1,235 kg est accepté (1 235 g), 1,5 bouteille est refusée.
5. **Le stock ne bouge que par mouvement tracé.**
   - Types : `purchase` (réception), `sale`, `return`, `transfer_in`, `transfer_out`, `adjustment`, `loss`, `breakage`, `expiry`, `consumption` (recette).
   - Jamais de modification silencieuse.
6. **Aucun « if secteur » dans le chemin de vente** (ADR-0009). La vente regarde le **type d'article** (`item_type`), pas le secteur :
   - `simple` → stock produit ;
   - `variant` → stock de la variante ;
   - `batch` → allocation FEFO sur les lots valides ;
   - `recipe` → consommation des composants si activée ;
   - `service` → aucun mouvement.

---

## 3. Modèle de données cible (migration additive `0022_multi_activity_catalog.sql`)

### 3.1 Nouvelles tables (toutes : `org_id`, RLS, policy `tenant_isolation`, FORCE)

| Table | Rôle | Colonnes clés |
|---|---|---|
| `activities` | Activités de l'entreprise | `sector` ∈ {clothing, bar_restaurant, pharmacy, salon, grocery, general}, `name` (unique par org, sans casse), `is_active`, `sort_order` |
| `product_packagings` | Unités et conversions (conditionnements) | `product_id`, `label` (« casier »), `factor` (en unités de base, ≥ 1), `barcode`, prix et coûts USD/CDF optionnels par conditionnement, `can_sell` |
| `product_batches` | Lots | `product_id`, `variant_id?`, `lot_number` (unique par produit), `manufactured_on`, `expires_on`, `blocked_at`, `blocked_reason`, `blocked_by` |
| `product_service_details` | Extension service | `product_id` (PK), `duration_minutes`, `commission_bps` (0–10 000) |
| `service_staff` | Personnel autorisé pour un service | `product_id`, `member_id` |
| `recipe_components` | Recettes et nomenclatures | `product_id` (plat), `component_product_id`, `component_variant_id?`, `qty_base` (entier, en unité de base du composant) |
| `branch_product_settings` | Réglages par succursale | `branch_id`, `product_id`, prix USD/CDF, `low_stock_threshold` (NULL = hérite du catalogue) |
| `catalog_price_history` | Historique des prix et coûts, **append-only** (trigger) | `product_id`, `variant_id?`, `packaging_id?`, `branch_id?`, `field` ∈ {price, cost}, `currency`, `amount_minor`, `changed_by`, `created_at` |

### 3.2 Colonnes ajoutées (toutes NULL ou avec valeur par défaut, donc sans impact sur l'existant)

**`categories`**
- `activity_id` (NULL = toutes activités).
- L'unicité du nom devient « par activité » : l'index `categories_org_name_uq` est remplacé par `categories_org_activity_name_uq`.

**`products`**

| Colonne | Défaut | Notes |
|---|---|---|
| `activity_id` | NULL | |
| `item_type` | `'simple'` | ∈ {simple, variant, batch, serial, service, recipe} |
| `base_unit` | NULL | NULL = identique à `unit` |
| `unit_factor` | 1 | |
| `attributes` | `'{}'` | jsonb objet |
| `consume_recipe` | false | |
| `requires_prescription` | false | |

**`product_variants`**
- `attributes` jsonb (`{"taille":"M","couleur":"Rouge"}`) ;
- `cost_usd_minor`, `cost_cdf_minor` ;
- `low_stock_threshold`.

**`stock_movements`**
- `variant_id`, `batch_id`, `supplier_id` (clés étrangères composites vers le même tenant) ;
- nouveaux index.

**`sales_items`**
- `qty_decimal numeric(14,3)`, `qty_base bigint`, `unit_label` ;
- `packaging_id` ;
- `line_cost_minor` (coût exact de la ligne, y compris pour les décimales et les recettes).

**Enum `stock_movement_type`** : + `loss`, `breakage`, `expiry`, `consumption`.

### 3.3 Règles de stock

**Stock d'un article dans une succursale**

| Mode | Calcul |
|---|---|
| Standard | `Σ qty_delta` |
| Par variante | `Σ qty_delta WHERE variant_id = v` (uniquement pour `item_type = 'variant'`) |
| Par lot | `Σ qty_delta WHERE batch_id = l` |

**Compatibilité**
- Un ancien produit qui avait déjà des variantes (mode `simple`) garde son stock **au niveau produit**.
- La variante reste enregistrée sur la ligne de vente.
- Aucun stock existant ne « disparaît ».

**Lot valide** : `blocked_at IS NULL AND (expires_on IS NULL OR expires_on >= current_date)`.
- Un lot périmé est **bloqué automatiquement à la vente** : il n'est jamais alloué.
- Le retrait (`expiry`, `loss`) et la destruction restent possibles, avec un motif obligatoire.

**Prix standard à la vente** (le serveur décide, le navigateur propose). Ordre de résolution :
1. prix du conditionnement vendu ;
2. prix de la variante ;
3. prix de la succursale ;
4. prix catalogue.

Tout autre prix exige `sales.price_override` (Owner).

### 3.4 Unicité des codes-barres

- Une vérification serveur porte sur les produits, les variantes et les conditionnements actifs de l'organisation.
- Elle est protégée par un verrou advisory par code (pas de course entre deux créations).
- Elle s'applique aux nouvelles écritures (création, changement de code). Les éventuels doublons historiques ne bloquent pas l'existant.
- Une requête de détection des doublons est fournie : §10.

---

## 4. Les 5 modèles métier (templates)

Chaque modèle définit :
- les **types d'article autorisés** ;
- les **champs** (id, libellé, type, obligatoire, options, aide, groupe essentiel ou avancé, ordre) ;
- les **unités** et **conditionnements suggérés** ;
- les **catégories par défaut**.

| Secteur | Types d'article | Champs essentiels | Champs avancés (repliés) | Unités / conditionnements |
|---|---|---|---|---|
| **Habillement / chaussures** | variantes, simple | marque, modèle | référence fournisseur, matière, genre, saison | pièce ; matrice taille × couleur ou pointure × couleur |
| **Bar / Restaurant** | simple (boisson), recette (plat), service | format/volume | contenant, degré d'alcool | bouteille, verre, portion ; casier, carton, pack |
| **Pharmacie** | lots, simple | nom commercial, DCI (générique), dosage, forme | présentation, laboratoire, classe, conservation | boîte, plaquette, flacon, tube ; carton |
| **Salon** | service, simple (produit revendu) | (service) catégorie de prestation ; (produit) marque | contenance | — ; durée, commission, personnel |
| **Alimentation / Épicerie** | simple, lots (périssables) | marque, conditionnement de vente | origine, périssable, poids variable | kg, g, L, ml, pièce ; sac, carton, paquet, bouteille |

Exemples livrés et testés :
- Casier de 20 bouteilles : achat 10 casiers = 200 bouteilles ; vente de 3 → **197**.
- Sac de 50 kg (base gramme, vente au kg) : vente de 1,5 kg → reste **48,5 kg**.
- Paracétamol : lots L1 (périmé), L2 (exp. 2027-03) et L3 (exp. 2028-01). Vente → FEFO sur L2, L1 jamais alloué.
- Brochette (recette) : 2 portions vendues consomment 2 × (200 g viande + 1 pain), si l'Owner l'a activé.

---

## 5. Parcours UX — « Ajouter un article » (assistant en 6 étapes)

1. **Activité** : cartes des activités de l'entreprise. Si aucune activité n'existe, on propose d'en créer une à partir d'un modèle.
2. **Catégorie** : filtrée par l'activité ; création rapide en ligne.
3. **Type d'article** : seuls les types du modèle sont proposés, chacun expliqué en une phrase.
   - « Article simple », « Avec tailles/couleurs », « Avec lots et péremption », « Plat/recette », « Service ».
4. **Fiche métier** : champs essentiels visibles, champs avancés dans un bloc « Plus de détails ».
   - Les champs obligatoires sont marqués `*` ; chaque champ a une aide.
   - Variantes : saisie des tailles, des couleurs, et génération de la matrice avec SKU, code-barres et prix par ligne.
   - Recette : sélection des ingrédients, quantité, coût théorique en direct.
   - Service : durée, commission, personnel autorisé.
5. **Prix et stock** :
   - prix de vente USD et/ou CDF ;
   - prix d'achat ;
   - unité de vente et unité de base (avec facteur) ;
   - conditionnement d'achat (ex. casier = 20) ;
   - seuil d'alerte ;
   - marge calculée en direct.
6. **Validation** :
   - récapitulatif lisible (« 1 casier = 20 bouteilles ») ;
   - stock initial optionnel dans la succursale choisie (par variante ou par lot) ;
   - création en **une seule transaction**.

**Règle d'or** : jamais plus d'environ 8 champs visibles à la fois. Tout ce qui ne s'applique pas au type d'article est masqué.

Autres écrans :
- **Catalogue** : filtres par activité ; badges du type d'article ; stock affiché dans l'unité de vente (« 48,5 kg », « 197 bouteilles »).
- **Réception rapide** : succursale, fournisseur, puis par ligne article, variante, conditionnement, quantité, coût, lot et péremption ; une validation unique.
- **Lots** : liste par produit et succursale (badges « périmé », « expire < 30 j », « bloqué ») ; bloquer, débloquer, retirer ou détruire avec motif.
- **Code-barres** : scanner → article trouvé, sinon proposition de création rapide pré-remplie. Les doublons sont refusés.

---

## 6. Règles Owner / Vendeur (appliquées côté serveur)

| Action | Owner / Admin | Gérant (manager) | Gestionnaire de stock | Vendeur / Caissier |
|---|---|---|---|---|
| Gérer les activités et catégories (`categories.manage`) | ✅ | ❌ | ❌ | ❌ |
| Créer ou modifier des articles, variantes, conditionnements, recettes ou services (`products.create` / `products.update`) | ✅ | ❌ | ❌ | ❌ |
| Bloquer ou débloquer un lot (`products.update`) | ✅ | ❌ | ❌ | ❌ |
| Réception, retrait, perte (`inventory.adjust`, limité aux succursales autorisées) | ✅ | ✅ | ✅ | ❌ |
| Voir le catalogue, les variantes et la disponibilité (`products.view`, `inventory.view`) | ✅ | ✅ | ✅ | ✅ (vendeur, en lecture seule) |
| Vendre au prix standard (`sales.create`, succursale autorisée) | ✅ | ✅ | ❌ | ✅ |
| Modifier un prix à la vente (`sales.price_override`) | ✅ | ❌ | ❌ | ❌ |

Toutes les routes passent par `authorize()`. Les tests prouvent qu'un vendeur reçoit `403` sur chaque écriture du catalogue.

---

## 7. Intégration POS, retours et rapports

- **Vente**
  - Charge utile rétro-compatible : `qty` peut avoir jusqu'à 3 décimales.
  - Nouveaux champs optionnels : `packagingId`.
  - Le serveur calcule `qty_base`, contrôle le stock dans la bonne portée (produit, variante ou lots FEFO) et écrit un ou plusieurs mouvements tracés.
- **Annulation et remboursement** : on rejoue **exactement** les mouvements de la vente, en sens inverse (même variante, même lot, mêmes composants de recette). Les ventes anciennes donnent le même résultat qu'avant.
- **Rapports**
  - Le coût utilise `line_cost_minor` quand il existe.
  - La valeur du stock divise par `unit_factor`.
  - USD et CDF restent séparés : aucune agrégation multi-devise.
- **Hors-ligne** : la file locale existante et la clé d'idempotence sont conservées. Le format de la charge utile est inchangé pour les anciens articles.

---

## 8. Plan par phases

| Phase | Contenu | État v1 |
|---|---|---|
| 1. Audit | ce document §1 | ✅ |
| 2. Moteur multi-activités | migration 0022, activités, catégories par activité, modèles, validation des attributs | ✅ |
| 3. Formulaires métier | assistant en 6 étapes, 5 modèles | ✅ |
| 4. Variantes, lots, unités | stock par variante, lots FEFO + blocage, conditionnements, décimales exactes, recettes, services | ✅ |
| 5. POS | vente, annulation et remboursement précis, rapports (coût, valeur du stock), décimales, conditionnement à la caisse | ✅ |
| 6. Tests métier et sécurité | Owner/Vendeur, multi-succursales, multi-activités, isolation tenant | ✅ (embedded Postgres) |
| 7. Plus tard | numéros de série (type réservé, masqué dans l'UI), ordonnances (drapeau enregistré, contrôle à la vente à concevoir), catalogue fournisseur (références et derniers coûts), consommables de service, champs personnalisés par l'Owner, import CSV des variantes, étiquettes, réservations salon | ⏳ |

---

## 9. Critères d'acceptation (tous couverts par `tests/integration/multi-activity-catalog.test.ts`)

1. Deux activités dans une même entreprise (Boutique + Bar), avec des catégories propres à chacune.
2. Un modèle d'habillement avec tailles et pointures (variantes structurées).
3. Une vente ne diminue **que** la variante vendue.
4. Le bar achète en casiers et vend à la bouteille : 10 × 20 = 200, vente de 3 → 197.
5. Un plat de restaurant consomme ses ingrédients (si l'option est activée ; sinon aucune consommation).
6. Une pharmacie avec plusieurs lots : FEFO, et les lots périmés sont bloqués.
7. Un service salon ne crée aucun mouvement de stock.
8. Un sac de 50 kg vendu au kg, avec des décimales exactes.
9. Un produit partagé garde des stocks distincts par succursale, et peut avoir un prix par succursale.
10. Un vendeur ne peut pas modifier un article (403 sur toutes les écritures).
11. Les rapports USD et CDF restent séparés.
12. Les anciens produits et transactions fonctionnent toujours (suite de tests existante verte, annulation identique).
13. *(bonus)* Codes-barres uniques entre produits, variantes et conditionnements.
14. *(bonus)* Réception en une étape : quantité, coût, lot et fournisseur.
15. *(sécurité)* Une organisation B ne voit ni les activités, ni les lots, ni les recettes de A.

---

## 10. Déploiement (uniquement après accord)

1. Relecture de ce document et du rapport, puis accord du propriétaire.
2. Commit sur `feat/multi-activity-catalog`, push, puis Pull Request vers `main` (CI 7/7).
3. Migration `0022` dans Neon (fichier SQL complet à coller dans **SQL Editor → Run**, avec une requête de vérification), **avant** le merge.
4. Merge, puis déploiement Vercel.

Requête de détection des doublons de codes-barres (lecture seule, à lancer avant si on veut ensuite une contrainte DB) :

```sql
SELECT org_id, barcode, count(*) FROM (
  SELECT org_id, barcode FROM products WHERE barcode IS NOT NULL AND barcode <> ''
  UNION ALL SELECT org_id, barcode FROM product_variants WHERE barcode IS NOT NULL AND barcode <> ''
) x GROUP BY org_id, barcode HAVING count(*) > 1;
```
