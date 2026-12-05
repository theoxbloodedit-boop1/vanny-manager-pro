# Paiement de l’abonnement en ligne (SasPay)

Les clients paient eux-mêmes leur abonnement VANNY par M-Pesa, Airtel Money,
Orange Money ou carte. L’abonnement est prolongé automatiquement : plus besoin
de saisir le paiement à la main dans la console.

## Comment ça marche (pour le client)

1. Le responsable (propriétaire ou admin) touche **« Payer maintenant »** dans le
   bandeau d’abonnement, ou **Paramètres entreprise → Abonnement VANNY**.
2. Page `/abonnement` : il choisit la formule, le nombre de mois (1, 3, 6, 12)
   et la monnaie ($ ou FC). Le prix total est affiché en grand.
3. Il est envoyé sur la page sécurisée SasPay, choisit son opérateur, entre son
   numéro et valide sur son téléphone.
4. Il revient sur VANNY : la page attend la confirmation puis affiche
   « Paiement reçu. Merci ! » avec la nouvelle date de fin. Si VANNY était en
   lecture seule, la vente redevient possible tout de suite.

Les employés ne voient pas ce bouton. Une entreprise limitée à la main par
l’équipe VANNY (lecture seule ou suspension manuelle) ne peut pas payer en
ligne : elle doit vous contacter.

## Règles de sécurité de l’argent

- **Le montant est calculé par le serveur** à partir des prix de la console,
  jamais envoyé par le téléphone du client.
- **Le webhook ne fait que « réveiller » VANNY.** Avant de prolonger quoi que ce
  soit, VANNY redemande à SasPay : session payée ? transaction réussie ? même
  montant ? même monnaie ? Un faux message ne peut donc rien prolonger.
- **Un paiement SasPay ne peut servir qu’une seule fois** (index unique en base).
  Un webhook reçu deux fois ne prolonge pas deux fois.
- **Montant ou monnaie différents** → statut « en vérification » : rien n’est
  prolongé et l’équipe vérifie à la main (voir plus bas).
- Le prolongement utilise **exactement la même fonction** qu’un paiement saisi
  dans la console : historique des paiements, journal, annulation possible.
- La clé API reste sur le serveur (jamais dans le navigateur).

## Frais

VANNY paie les frais SasPay (`fee_charge_mode: DEDUCTED`) : le client paie le
prix rond, VANNY reçoit le montant moins les frais. Le montant net reçu est
noté dans chaque paiement (« net reçu … »).

⚠️ SasPay n’accepte ce choix depuis l’API que si l’option **« Autoriser le
client API à choisir le mode de frais »** est activée sur le compte. Sinon il
applique le réglage par défaut du compte. **Dans le tableau de bord SasPay,
mettez le mode de frais par défaut sur « Déduit » (deducted)** : ainsi c’est
correct dans les deux cas.

## Mise en service (une seule fois)

### 1. Base de données

Coller `MIGRATION-0026-a-coller-dans-Neon.sql` dans Neon → SQL Editor →
production → Run. Toutes les lignes du résultat doivent dire « OK ».

### 2. Clé API SasPay

Tableau de bord SasPay → Clés API → nouvelle clé, portée **PAYIN** (ou BOTH).
Copier la clé `sk_live_…`.

### 3. Webhook SasPay

Tableau de bord SasPay → Webhooks → ajouter :

- URL : `https://<votre-domaine>/api/webhooks/saspay`
  (le même domaine que `APP_PRODUCTION_URL`)
- Événements : `transaction.success` (et si possible `transaction.failed`,
  `transaction.cancelled`)
- Copier le **signing secret** (affiché une seule fois).
- **À faire APRÈS la mise en ligne du code** : SasPay teste l'adresse avant
  d'accepter le webhook. Si le code n'est pas encore en ligne, SasPay affiche
  « Cet endpoint webhook ne répond pas correctement ».
- Test rapide : ouvrir `https://<votre-domaine>/api/webhooks/saspay` dans un
  navigateur doit afficher `{"ok":true,"service":"saspay-webhook"}`.
- Tant que `SASPAY_WEBHOOK_SECRET` n'est pas sur Vercel, l'adresse répond 200
  mais **ignore** les appels (aucun abonnement prolongé) : on peut donc créer le
  webhook d'abord, puis mettre le secret sur Vercel et redéployer.

### 4. Variables Vercel (Production)

| Variable | Valeur |
| --- | --- |
| `SASPAY_API_KEY` | la clé `sk_live_…` |
| `SASPAY_ENV` | `live` (ou `sandbox` pour un compte de test) |
| `SASPAY_WEBHOOK_SECRET` | le signing secret du webhook |
| `APP_PRODUCTION_URL` | `https://<votre-domaine>` (adresse de retour après paiement) |
| `SASPAY_CUSTOMER_EMAIL_FALLBACK` | facultatif — e-mail utilisé pour les clients inscrits avec un numéro WhatsApp (sinon `LEGAL_CONTACT_EMAIL`, sinon support@vanny.app) |

Puis **Redeploy**. Sans `SASPAY_API_KEY` + `SASPAY_ENV`, le bouton n’apparaît
pas et la page dit « Bientôt disponible » : rien ne casse.

La clé et l’environnement doivent aller ensemble : une clé `sk_test_` avec
`live` (ou `sk_live_` avec `sandbox`) est refusée.

### 5. Prix en francs

Console VANNY → Réglages → **Prix (FC)** pour chaque plan. Ce prix n’est jamais
calculé depuis le dollar. Laissez **0** pour ne proposer que le dollar.

### 6. Premier test

Avec un compte live : créez une entreprise de test, mettez **son** prix à 1 $
dans sa fiche client (console), payez 1 mois depuis `/abonnement`, vérifiez la
prolongation dans la fiche. Le prix propre d’un client est prioritaire sur le
prix du catalogue pour son plan actuel ; les autres clients ne sont pas touchés. Idéal : créer aussi un compte
**sandbox** SasPay gratuit (sans KYC) pour tester sans argent réel
(`SASPAY_ENV=sandbox`, numéro de test finissant par 0 = succès, 1 = échec).

## Si un paiement est « en vérification »

Cela arrive seulement si SasPay confirme un paiement d’un montant ou d’une
monnaie différents de ce qui était demandé, ou si la même transaction est
présentée deux fois. Rien n’a été prolongé.

1. Vérifier la transaction dans le tableau de bord SasPay (référence).
2. Si l’argent est bien arrivé : enregistrer le paiement à la main dans la
   console (fiche client → Paiement), méthode au choix, en notant la référence.
3. Sinon : rien à faire (ou rembourser depuis SasPay).

La table `subscription_checkouts` garde toutes les tentatives (`status`,
`error_code`, `provider_reference`).

## Fichiers

- `src/server/saspay.ts` — client HTTP SasPay, signature webhook, montants
- `src/server/subscription-checkout.ts` — démarrage, vérification, prolongement
- `src/app/abonnement/page.tsx` — page client
- `src/app/api/billing/*`, `src/app/api/webhooks/saspay/route.ts` — routes
- `src/db/migrations/0026_subscription_checkouts.sql` — table des tentatives
- Tests : `tests/unit/saspay.test.ts`, `tests/integration/saspay-checkout.test.ts`
