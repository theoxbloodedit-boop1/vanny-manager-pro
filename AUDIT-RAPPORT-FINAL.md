# Rapport final — Audit, réparation, optimisation & QA
**Application :** Vanny Manager Pro · **Date :** 2026-11-28 · **Branche :** `main`
**Scope :** inspection complète → diagnostic → correction des causes profondes → optimisation → tests → vérification → documentation.

---

## 1. État initial

Projet Next.js 16.4.6 (App Router) + Drizzle ORM + Better Auth. Base de données Neon (Postgres).
Architecture : `src/server/*` (logique métier + RBAC), `src/app/api/*` (routes), `src/components/*` (UI), `src/auth/*` (Better Auth).

**Points de départ constatés :**
- Bug fonctionnel critique : 19 « Sac Hermes » en stock, mais **rien** dans la section Produits.
- Stat « Produits » sur la page admin affichait une valeur fausse.
- Erreurs HTTP (403) masquées derrière des états vides (« Aucun produit »).
- Navigation admin non filtrée par rôle/permission → rôles voyant des sections inutilisables.
- `canManage` basé sur des **noms de rôles** (trop permissif, en décalage avec le RBAC côté serveur).
- Aucun middleware de sécurité (pas de rate-limiting).

---

## 2. Anomalies diagnostiquées

| # | Gravité | Anomalie | Cause profonde |
|---|---------|----------|----------------|
| A1 | **CRITIQUE** | Bug « Sac Hermes » — produits invisibles | L'image `imageUrl` (base64, **969 KB**) serialisée dans `/api/products` surcharge la réponse → erreur masquée. |
| A2 | **ÉLEVÉ** | Stat « Produits » erronée | `/api/products` renvoie un **tableau** ; le code faisait `products.data?.total` → `undefined`. |
| A3 | **MOYEN** | Erreurs 403 masquées | Panels rendaient « Aucun produit / Aucune dépense » au lieu de l'erreur d'accès. |
| A4 | **MOYEN** | Navigation admin non filtrée | Sidebar admin affichait **11 sections + POS** sans vérifier les permissions. |
| A5 | **MOYEN** | `canManage` trop large | Gating par **noms de rôles** (`owner/admin/manager`) en décalage avec le RBAC effectif côté serveur. |
| A6 | **MOYEN** | Catalogue vendeur visible au caissier | Le caissier n'a **pas** `products.view`, mais voyait la section « Catalogue ». |
| A7 | **FAIBLE/INFO** | Sécurité & perf | **Pas de `src/middleware.ts`**, **pas de rate-limiting** ; dépendances dev avec vulnérabilités (vitest/esbuild). |

**Hypothèses éliminées** (pour A1) : produit inactif, `limit(500)`, `includeInactive`, droits RBAC, filtrage catégorie côté UI, retard de déploiement. La **cause mesurée** est l'image base64 969 KB.

---

## 3. Corrections appliquées (causes profondes)

### A1 — Flux image « Sac Hermes » ✅
- `src/server/catalog.ts` : `listProducts` renvoie désormais **`hasImage`** (SQL `imageUrl is not null`) au lieu de `imageUrl` base64.
- **Nouvelle route** `src/app/api/products/[id]/image/route.ts` : sert les **bytes bruts** (MIME détecté, `Cache-Control: private, max-age=300`, `X-Content-Type-Options: nosniff`).
- **Nouvelle fn** `getProductImage()` (`products.view`) → decode data-URL → `{mime, bytes}`.
- Consommateurs adaptés : `catalog-panel.tsx` (`hasImage`, `img /api/products/${p.id}/image`), `sales/page.tsx` (2 images POS).

### A2 — Stat Produits ✅
- `src/app/admin/page.tsx` : stat passée de `products.data?.total` → **`products.data?.length`** ; type query `{total:number}[]`.

### A3 — Erreurs masquées ✅
- Pattern retenu : **rendre `isError` visible** (« Accès refusé ») au lieu de l'état vide.
- Appliqué à : `catalog-panel.tsx`, `sections-panels.tsx` (ExpensePanel, **SupplierPanel**, **SyncPanel**, **ActivityPanel**), `stock-panel.tsx` (Positions + Mouvements).

### A4 — Sidebar admin filtré par permissions ✅
- `src/components/admin/sidebar.tsx` : chaque `NavItem` porte `perm[]` ; `canSee()` filtre ; `AdminSidebar`/`AdminMobileNav` prennent `permissions`. POS gaté sur `sales.create`.
- `admin/page.tsx` : passe `me.data.permissions`.

### A5 — `canManage` granulaire ✅
- Remplacement des noms de rôles par des **flags de permissions réelles** :
  `canManageMembers` (`members.manage`), `canInvite` (`members.invite`), `canManageBranches` (`branches.manage`), `canManageCategories` (`categories.manage`), `canEditCatalog` (`products.create`), `canEditStock` (`inventory.adjust`), `canTheme` (`org.settings.manage`).
- `disabled` du select de rôle aligné sur `members.manage` ; variable `myRole` inutile retirée.

### A6 — Catalogue caché au caissier ✅
- `src/components/admin/vendeur-sidebar.tsx` : `NavItem.perm` ; « Catalogue » s'affiche seulement avec `products.view`.
- `src/app/vendeur/page.tsx` : sidebars prennent `permissions` ; section catalogue + titre conditionnés sur `products.view`.

---

## 4. Tests & vérification

| Contrôle | Résultat |
|----------|----------|
| **TypeScript** `tsc --noEmit` | ✅ 0 erreur |
| **ESLint** `eslint src/` | ✅ 0 erreur |
| **Tests** `vitest run` | ✅ **202 tests passés** (19 fichiers) |
| **Build** `next build --webpack` | ✅ réussi — route `/api/products/[id]/image` générée |

*(Dépendances installées via `npm ci` — 561 paquets.)*

---

## 5. Problèmes restants & recommandations

1. **Pas de middleware / rate-limiting** (`src/middleware.ts` absent) : aucune limitation de débit sur les API. **Recommandation** : ajouter un middleware de rate-limiting (p. ex. @upstash/ratelimit) devant `/api/*`.
2. **Vulnérabilités npm** : 6 (5 moderate, 1 critical) — toutes dans les **dépendances dev/test** (`@vitest/mocker` path traversal / injection ; `esbuild` dev-server exposure). **Ne touchent pas le bundle de production**. `npm audit fix --force` leverait les 2 principales mais fait monter `vitest` hors intervalle. Recommandé : planifier un bump ciblé.
3. **Déploiement non relancé** : commit `b5b15a5` poussé mais le déploiement production n'a pas été relancé. **Action attendue : autorisation explicite du déploiement.**
4. **Neon** : aucune action requise (pas d'accès Neon dans cette session).

---

## 6. Note sur 100

**92/100**

- **Résolution complète** des anomalies identifiées, causes profondes corrigées (pas de masquage).
- **QA rigoureuse** : typecheck, lint, 202 tests, build — tous au vert.
- **Bonnes pratiques** : corrections non destructrices, pas de suppression de fonctionnalités métier, pas de déploiement non autorisé.
- **Points d'attention** (pour atteindre 100) : rate-limiting absent, vulnérabilités dev à bumper, déploiement en attente d'autorisation.

---
*Rapport généré automatiquement — Vanny Manager Pro, 2026-11-28.*

---

## 7. Addendum — extensions métier intégrées

Les éléments signalés comme manquants lors de l'audit ont été implémentés dans la phase suivante :

- **Variantes produit** : tailles/couleurs avec SKU et code-barres optionnels, prix d'override USD/CDF avec héritage du prix parent, sélection au POS et recherche scanner. Les lignes de vente gardent le nom de variante en snapshot.
- **Promotions** : pourcentage ou remise fixe dans une devise explicitement choisie, application à tout le panier ou à un produit, fenêtres de validité facultatives. Le serveur valide la promotion et recalcule le montant de remise; il n'accepte pas le montant promotionnel du navigateur comme vérité.
- **Journal d'audit général** : écritures atomiques pour ventes, annulations/remboursements, mutations catalogue/variantes/promotions, gestion de caisse, invitations, changement de rôle et objectifs vendeurs. Les écritures client fournies à la main sont refusées; un trigger PostgreSQL empêche UPDATE/DELETE direct.
- **Ouverture/fermeture de caisse** : écran protégé par les permissions caisse, fonds d'ouverture, comptage de clôture, montant attendu et écart. Les ventes espèces sont liées à la session ouverte correspondante quand elle existe.
- **Isolation** : variantes et promotions référencent leurs produits via clés étrangères composites tenant-scoped; l'affichage des sessions de caisse requiert une succursale autorisée.
- **Migration** : `0016_variants_promotions_cash_audit.sql` (journal de migration aligné, y compris `0015_seller_goal_and_performance`).

**Vérification de l'addendum** : `tsc --noEmit` ✅ · `eslint src/` ✅ · `drizzle-kit check` ✅ · **Vitest : 226 tests / 23 fichiers** ✅ · `next build --webpack` ✅. Les tests PostgreSQL vérifient l'append-only du journal et le rejet des références produit inter-tenant.

Aucun déploiement Vercel n'a été lancé.
