# Sauvegardes et restauration — VANNY Manager Pro

Ce document explique **comment les données des commerces sont protégées** et
**que faire si quelque chose casse**. À garder à portée de main.

## 1. Les 3 protections

| Protection | Qui la fait | Délai | À quoi elle sert |
|---|---|---|---|
| **Historique Neon** (PITR) | Neon, automatiquement | Quelques jours selon le plan Neon | Revenir **à la minute près** après une erreur (ex. suppression par erreur hier à 14 h 32). |
| **Sauvegarde de nuit chiffrée** | GitHub Actions (`.github/workflows/backup.yml`), chaque nuit à 01 h 15 (heure de Lubumbashi) | 14 jours (jusqu'à 90) | Copie **hors de Neon** : si le compte Neon est perdu, piraté ou supprimé. Chaque nuit, la copie est **restaurée pour la tester** avant d'être gardée. |
| **Export Excel** | Le commerçant lui-même (Rapports → « Télécharger en Excel ») | Il garde le fichier | Le commerçant a **ses propres chiffres** (ventes, stock, dépenses, clients) et peut les donner à son comptable. |

> Une sauvegarde qu'on n'a jamais restaurée n'est pas une sauvegarde. C'est
> pour ça que le workflow restaure chaque copie dans une base vide et compare
> les chiffres avant de la garder.

## 2. Mise en place (une seule fois)

1. **Neon** → votre projet → *Connect* → choisir le rôle **propriétaire**
   (`neondb_owner`, ou celui créé par la console), **décocher « Connection
   pooling »** et copier l'URL. Elle **ne doit pas** contenir `-pooler`.
   - ⚠️ Ne pas utiliser le rôle de l'application (`vanny_tenant_app`) : il est
     limité par la sécurité par commerce (RLS) et la sauvegarde échoue avec
     `query would be affected by row-level security policy`. C'est voulu :
     mieux vaut un échec visible qu'une sauvegarde vide.
2. **Créer une phrase secrète** d'au moins 32 caractères (par exemple 6 mots
   au hasard + des chiffres). **La noter hors de GitHub** : gestionnaire de mots
   de passe **et** papier dans un coffre. **Sans elle, les sauvegardes sont
   illisibles, même pour nous.**
3. **GitHub** → dépôt → *Settings* → *Secrets and variables* → *Actions* →
   *New repository secret* :
   - `BACKUP_DATABASE_URL` = l'URL de l'étape 1
   - `BACKUP_PASSPHRASE` = la phrase de l'étape 2
   - (facultatif, onglet *Variables*) `BACKUP_RETENTION_DAYS` = `30`
4. **Tester tout de suite** : onglet *Actions* → « Sauvegarde base de données
   (chaque nuit) » → *Run workflow*. Après 2–5 minutes, la case doit être
   verte et le résumé affiche un tableau Production / Restaurée.
5. Activer les e-mails d'échec : GitHub → photo de profil → *Settings* →
   *Notifications* → *Actions* → « Only notify for failed workflows ».

## 3. Que faire si…

### a) « Quelqu'un a supprimé des données par erreur » (il y a moins de quelques jours)

Utiliser **l'historique Neon**, c'est plus rapide et plus précis :

1. Neon → *Branches* → *Create branch* → *From a point in time* → choisir
   l'heure **juste avant** l'erreur.
2. Se connecter à cette branche et vérifier que les données y sont.
3. Deux choix :
   - **Récupérer seulement ce qui manque** (recommandé si l'erreur concerne un
     seul commerce) : copier les lignes de la branche vers la production.
     Demander de l'aide technique.
   - **Tout remettre** : Neon → *Restore* de la branche principale à ce moment.
     ⚠️ Tout ce qui a été vendu **après** ce moment, dans **tous** les commerces,
     est perdu. Prévenir les clients avant.

### b) « Le compte Neon est perdu / la base n'existe plus »

1. GitHub → *Actions* → « Sauvegarde base de données » → la dernière exécution
   verte → en bas, *Artifacts* → télécharger `vanny-db-AAAA-MM-JJTHHMMZ`.
2. Sur un ordinateur avec PostgreSQL 17 installé :

   ```bash
   unzip vanny-db-*.zip
   sha256sum -c vanny-*.sha256          # doit afficher « OK »
   gpg --decrypt --output vanny.dump vanny-*.dump.gpg   # demande la phrase secrète
   ```

3. Créer un **nouveau projet Neon** (même région), copier l'URL **directe** du
   rôle propriétaire, puis :

   ```bash
   pg_restore --no-owner --no-privileges -d "postgresql://…neondb_owner…/neondb" vanny.dump
   ```

4. Recréer le rôle de l'application et ses droits : suivre
   `docs/NEON-SETUP.md` (section rôles), puis mettre la nouvelle URL dans
   Vercel (`DATABASE_URL`, `AUTH_DATABASE_URL`) et redéployer.
5. Vérifier : se connecter avec un compte de test, ouvrir Rapports, comparer
   avec le dernier export Excel d'un commerce.

**Perte maximale** dans ce cas : les ventes depuis la dernière sauvegarde de
nuit (moins de 24 h). Les caisses hors-ligne qui n'ont pas encore synchronisé
renverront leurs ventes à la reconnexion.

### c) « La sauvegarde de nuit est rouge »

| Message | Cause | Solution |
|---|---|---|
| `Secrets manquants` | Secrets pas créés | Étape 2.3 |
| `URL DIRECTE` | URL avec `-pooler` | Reprendre l'URL sans pooling |
| `row-level security policy` | Mauvais rôle | Utiliser le rôle propriétaire |
| `password authentication failed` | Mot de passe Neon changé | Mettre à jour `BACKUP_DATABASE_URL` |
| `comptes restaurés ne correspondent pas` | Copie incomplète | Relancer ; si ça recommence, ne pas supprimer les anciennes copies et demander de l'aide |

## 4. Sécurité

- Le fichier gardé par GitHub est **chiffré (AES-256)** : quelqu'un qui le
  vole ne peut rien lire sans la phrase secrète. La copie non chiffrée est
  effacée avant l'envoi.
- Seuls les administrateurs du dépôt GitHub peuvent télécharger les copies.
  Activer la double authentification (2FA) sur ces comptes.
- Changer la phrase secrète : mettre la nouvelle dans GitHub **et garder
  l'ancienne** tant que d'anciennes copies existent (14 jours).
- La sauvegarde contient des données personnelles (noms, téléphones des
  clients) : la page `/confidentialite` mentionne ces copies de sécurité et
  leur durée.

## 5. Vérifié le 5 décembre 2026

Test complet sur PostgreSQL 17 avec toutes les migrations (44 tables avec
sécurité par commerce, 41 règles) et un rôle propriétaire non-superuser
avec BYPASSRLS (comme Neon) :

- sauvegarde → restauration dans une base vide **sans aucune erreur** ;
- comptes identiques (organisations, utilisateurs, clients) ;
- les 44 tables protégées et les 41 règles sont bien restaurées ;
- déchiffrement → fichier **identique** à l'original ; mauvaise phrase refusée ;
- avec le rôle de l'application : échec clair (pas de sauvegarde vide).
