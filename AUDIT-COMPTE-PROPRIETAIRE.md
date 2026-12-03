# Audit du compte propriétaire — Vanny Manager Pro

**Branche :** `main`
**Dernier commit de code avant la mise à jour :** `ca7bfb6`
**Périmètre réalisé dans cette passe :** analyse des captures, correction du coffre-fort, durcissement de l’impression Bluetooth BLE, vérifications de code/tests.
**Important :** audit local du dépôt et tests sur base PostgreSQL jetable; aucune lecture/écriture de la base de production, aucun test physique Bluetooth et aucun contrôle Vercel n’ont été possibles.

## A. Audit et causes constatées

### 1. Erreurs de catalogue dans les captures — priorité haute, cause production à confirmer

Le code actuel de `listProducts()` interroge `product_variants` même pour une recherche vide; les sections variantes et promotions utilisent également leurs nouvelles tables. La migration `0016_variants_promotions_cash_audit.sql` crée ces tables. Si cette migration n’est pas appliquée à la base utilisée par la production, ces appels peuvent produire les « Unexpected server error » observés, alors que les catégories et l’ancien ledger de stock répondent encore.

C’est une explication fortement compatible avec les captures, **pas une preuve** : aucun log de production ni état du schéma n’a été consultable. Le build Next.js ne lance pas `db:migrate`; le schéma est migré via l’étape Drizzle distincte (`DIRECT_URL`). Ne pas relancer une migration de production avant d’avoir identifié la base et vérifié son historique/backup.

Les zéros des rapports peuvent aussi signifier qu’aucune vente au statut `completed` n’existe dans la période choisie. Les captures seules ne permettent pas de distinguer « aucune transaction » de « mauvaises données/organisation/schema ».

### 2. Coffre-fort — défauts établis et corrigés

- Le solde était calculé uniquement avec les **100 derniers mouvements**, alors que la liste d’activité est volontairement limitée à 100. Après ce seuil, le solde affiché pouvait être faux.
- La barre utilisait un pourcentage non borné et n’affichait aucun texte à 0 %, donnant l’impression d’être absente.
- Le champ de paiement présentait une somme en devise majeure, mais transmettait la valeur comme unités mineures (centimes); ex. `50` devenait 50 centimes au lieu de 50 unités.
- Les paiements/retraits concurrents pouvaient vérifier la même disponibilité et dépenser deux fois le solde.
- Un paiement supérieur au reste était silencieusement réduit côté serveur.
- L’action directe « régler » ne débite pas le coffre; son libellé a été clarifié comme paiement hors coffre.

### 3. Bluetooth et points de vente

- L’application avait déjà une tentative d’impression ESC/POS via Web Bluetooth, mais écrivait toujours en mode « sans réponse », envoyait des blocs non segmentés et retombait arbitrairement sur le premier service GATT trouvé.
- Le registre `devices` actuel est celui de la synchronisation; il ne représente pas des périphériques matériels par poste de vente.
- Il n’y a pas de modèle de terminal/POS identifié dans l’architecture actuelle pour attacher sûrement une imprimante/un scanner à un poste distinct. Stocker un unique choix « par boutique » risquerait de partager une imprimante entre POS — décision volontairement évitée.
- Le scanner actuel fonctionne comme saisie code-barres (lecteur HID/clavier wedge); il ne découvre pas ni ne pilote tous les scanners Bluetooth.
- Web Bluetooth donne accès à des périphériques **BLE/GATT** compatibles, pas à tous les appareils Bluetooth ni aux imprimantes Bluetooth Classic/SPP. L’API nécessite un contexte sécurisé et un geste utilisateur pour demander un appareil; sa disponibilité navigateur est limitée. Pour Classic, iOS/Safari ou l’exécution en arrière-plan, il faut une intégration native ou un pont matériel/local. Référence : [MDN — Web Bluetooth API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Bluetooth_API).

## B. Corrections poussées

### `b47e5f9` — coffre-fort
- Solde SQL agrégé depuis tout le ledger; les 100 mouvements restent seulement une fenêtre d’historique.
- Barre accessible avec rôle `progressbar`, pourcentage visible et borné entre 0 et 100.
- Montant de paiement converti de la devise majeure vers les unités mineures.
- Verrous transactionnels par organisation/devise et verrouillage de l’obligation afin de prévenir les retraits/paiements concurrents qui dépasseraient le solde.
- Dépassement du reste refusé explicitement; montant nul d’obligation interdit à la création.

### `ca7bfb6` — Bluetooth BLE d’impression
- Vérification de disponibilité du Bluetooth/contexte HTTPS, statut explicite dans le POS.
- Refus des services arbitraires; seules les caractéristiques d’écriture du service GATT reconnu sont utilisées.
- Respect du mode d’écriture supporté et envoi par paquets BLE prudents de 20 octets.
- Détection de perte de connexion et bouton d’impression d’un vrai ticket de test.
- Erreurs claires quand appareil/service non compatible.

Aucun identifiant secret ni valeur d’accès n’a été ajouté. Aucune donnée métier ou migration de production n’a été modifiée.

## C. Validation

- `vitest run` : **246 tests réussis / 28 fichiers**.
- `tsc --noEmit` : réussi.
- ESLint `src tests` : réussi.
- `drizzle-kit check` : réussi.
- Build de production Next.js : réussi.
- Tests supplémentaires : solde avec >100 mouvements, retraits concurrents, refus d’un trop-grand paiement, pourcentages limites, choix d’une caractéristique BLE inscriptible et fragmentation des paquets.
- Le test Bluetooth est un test logiciel avec caractéristiques simulées; aucun périphérique réel n’était connecté. L’impression réelle et la lecture sur un scanner doivent être validées sur vos appareils/navigateurs.

**Avertissement non bloquant :** Next.js signale la dépréciation de la convention `middleware` au profit de `proxy`.

## Mise à jour — fiabilité du coffre et expérience de vente

Cette mise à jour traite les quatre captures récentes sans toucher aux données ni lancer de migration de production :

- Le Coffre-fort n’affiche plus un état vide trompeur en cas d’échec de chargement; il présente une erreur et un bouton de nouvel essai. Les formulaires conservent leurs valeurs si le serveur refuse l’action, et les réponses HTTP vides/non JSON donnent un message exploitable plutôt qu’une exception `Unexpected end of JSON input`.
- La vue propriétaire distingue désormais un catalogue/statistique en erreur d’un vrai compte à zéro et permet de relancer le chargement.
- Le POS gagne une recherche locale, un scan qui exige un code-barres exact (sans ajouter arbitrairement le premier résultat approximatif), un affichage du stock, et empêche de changer de devise ou de succursale avec un panier non vide. Le total des ventes récentes utilise la devise de chaque vente; le ticket imprimé indique le vendeur, pas le nom du client.
- La file de ventes hors ligne retire les entrées synchronisées par clé idempotente (et non par identité d’objet JSON), évitant qu’elles restent indéfiniment en attente. Une même commande conserve sa clé lors d’une réponse ambiguë afin de prévenir les doublons.
- La suite de tests complète après cette passe est de **246 tests / 28 fichiers**. TypeScript, ESLint, `drizzle-kit check`, garde PWA et build de production réussissent.

La cause serveur des erreurs de production ne peut toujours pas être confirmée depuis les captures. Vérifier l’état du déploiement et la migration `0016` sur la base réellement attachée au site reste nécessaire; cette mise à jour ne prouve pas que les erreurs serveur disparaîtront après déploiement.

## D. GitHub et déploiement

- Branche : `main`.
- Push confirmé : `b47e5f9`, puis `ca7bfb6` vers le dépôt existant; push sans force.
- Vercel : lecture du projet refusée par le connecteur (« Access denied »). Le déploiement, son résultat et les variables de connexion n’ont donc pas été confirmés.
- Production : migration courante inconnue. L’état `0016` doit être vérifié sur la base réellement attachée au domaine avant toute affirmation que les erreurs visibles dans les captures sont résolues.

## E. État final par capacité demandée

| Capacité | État |
|---|---|
| Récupération d’organisation basée sur appartenance | **Corrigée et testée** (`b800df8`), déploiement non vérifié |
| Barre du coffre et agrégat de solde | **Corrigés et testés localement**, production non vérifiée |
| Opérations de caisse du coffre / concurrence | **Tests automatisés réussis**; valeurs de production non inspectées |
| Variantes/promotions/catalogue visibles dans les captures | **Code compilé et testé localement**; probable dépendance migration `0016`, schéma production non vérifié |
| Membres/invitations existants | **Données préservées**; contenu réel non accessible dans cet audit |
| Dashboard central multi-boutiques, BI et équipes | **Partiellement implémenté dans l’application existante**; tests et captures seuls ne valident pas l’expérience métier complète |
| Plusieurs postes POS avec rattachement matériel propre | **Non implémenté dans cette passe**; absence de modèle terminal dédiée identifiée |
| Impression BLE ESC/POS | **Code BLE amélioré et tests protocole passés**; non validé sur imprimante physique; pas de compatibilité Classic garantie |
| Détection/pilotage Bluetooth de scanners | **Non implémenté**; saisie HID clavier uniquement |
| Reconnexion automatique et gestionnaire équipements par POS | **Non implémentés**; exigent d’abord identité de terminal/POS et tests matériels |
| Déploiement Vercel / migrations de production | **Bloqué** par l’accès Vercel refusé; aucune action risquée sur les données n’a été tentée |

## Étape nécessaire pour conclure sur les captures

Vérifier dans Vercel que le projet de production utilise la base attendue, contrôler l’historique Drizzle et confirmer la présence de la migration `0016`. Le connecteur doit avoir au minimum un accès de lecture au projet/déploiement et à son statut. Les valeurs complètes des variables DB ne doivent pas être partagées dans le chat.
