# AGOA RDV — propositions de rendez-vous et tournée à vélo

Application Windows (Electron) de l'agence Rémi Thollet Architecte : à partir d'une demande de rdv (mail ou appel), elle propose 3 créneaux
compatibles avec l'agenda de Rémi et sa tournée à vélo (temps Google Maps), prépare le brouillon de réponse dans Gmail, puis inscrit et confirme le rdv dans Google Agenda.

- **Spécification** : `docs/conception.md` ; **plan** : `docs/superpowers/plans/`.
- **Dépôt** : `agence-rt/rdv`.

## Installation

Par le lanceur AGOA : onglet **APP TEST**, application « AGOA RDV » (installateur `AGOA-RDV-Setup-<version>.exe`, publié dans les Releases du dépôt `agence-rt/rdv`). Les mises à jour suivantes sont proposées automatiquement.

## Prérequis (à faire une fois)

1. **Google OAuth** : le même client OAuth interne qu'AGOA ML, avec en plus le droit `calendar.events` ajouté sur l'écran de consentement. Ajouter les secrets `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` dans le dépôt `agence-rt/rdv` (le workflow les écrit dans `resources/google-client.json` à la construction). Seuls les comptes `@remithollet.fr` sont acceptés.
2. **Clé Google Maps** : activer **Routes API** dans le projet Google Cloud, créer une clé restreinte à Routes API avec un plafond journalier, puis la saisir dans **Réglages** de l'application (stockée dans le coffre local Windows, `maps_key`). Sans clé, quota dépassé ou réseau coupé : retour à une estimation, créneaux marqués « temps estimés ».
3. **Feuille Ragic « RDV »** dans la base `agoa`, avec ces champs aux **libellés exacts** :
   Code immeuble ; Adresse ; Format ; Urgence ; Durée ; Date demande ; Date limite ; Origine ; Lien mail ; Thread ID ;
   Contacts sur place ; Gestionnaire ; E-mail gestionnaire ; Téléphone gestionnaire ; Code porte ;
   Statut ; Créneaux proposés ; Créneau retenu ; Événements Google ; Brouillon ID ; Messages au brouillon ; Saisi par ; Notes ;
   **Objet** (facultatif : titre de l'événement ; absent, il n'est ni signalé ni écrit).
   « Créneaux proposés », « Événements Google » et « Notes » sont en **texte long** (du JSON y est stocké).
   Chemin de la feuille : variable d'environnement `AGOA_RDV_PATH`, sinon la valeur par défaut de `src/config.js` (`/rendez-vous/11`). Immeubles : `/agoa/3` (lecture).
4. **Clé Ragic** : fournie par le lanceur AGOA (`AGOA_RAGIC_*` ou `C:\AGOA\_connexions\connexions.dat`).

## Fonctionnement

- **Aucun mail n'est envoyé** : l'application crée seulement des **brouillons** (dans le fil Gmail si la demande vient d'un mail).
- Aucune écriture dans l'agenda sans clic. Les créneaux proposés sont inscrits dans l'agenda `agence@remithollet.fr` comme événements **« à confirmer »**, avec un marqueur dans l'événement (bleu : sur site ; violet clair : visio).
- **Confirmer** passe l'événement retenu en confirmé (rose : sur site ; violet foncé : visio) et supprime les autres propositions ; **Annuler** supprime les événements à confirmer. Ces actions ne touchent que les événements créés par l'application : un rdv déjà dans l'agenda n'est jamais déplacé ni modifié.
- Une réponse reçue dans le fil (d'une adresse hors `@remithollet.fr`, après la création du brouillon) fait apparaître « Réponse reçue ».

## Développement

```
npm ci
npm test        # tests Node, sans réseau
npm start       # lance l'application
npm run icons   # régénère build/icon.png et icon.ico
npm run dist    # installateur Windows (NSIS) : dist/AGOA-RDV-Setup-<version>.exe
```

À chaque mise à jour : augmenter `version` dans `package.json`, ajouter une ligne dans `DEPLOIEMENTS.md`, publier une Release (workflow `build.yml`).
Identifiants OAuth en local : `resources/google-client.json` (modèle : `google-client.example.json`).

## Entrée du catalogue du lanceur (dépôt `agence-rt/agoa`, `catalog.json`)

```json
{ "id": "rdv", "onglet": "test", "code": "RDV", "nom": "AGOA RDV",
  "description": "Rendez-vous de Rémi : créneaux selon l'agenda et la tournée à vélo, mail de proposition, confirmation",
  "repo": "agence-rt/rdv", "asset": "AGOA-RDV-Setup-*.exe", "exe": "AGOA RDV.exe" }
```
