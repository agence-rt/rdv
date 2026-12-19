# AGOA RDV — fiche de conception

*19 décembre 2026 — validée*

## 1. Pourquoi

Caler un rendez-vous de Rémi prend du temps : il faut retrouver les infos de l'immeuble, regarder l'agenda, imaginer les trajets à vélo, écrire le mail, puis penser à inscrire le rdv une fois confirmé. AGOA RDV fait tout ce circuit dans une seule application, pour que n'importe qui à l'agence puisse proposer un créneau cohérent en deux minutes.

## 2. Le circuit

1. Une demande de rdv arrive par mail ou par téléphone.
2. L'utilisateur fixe l'urgence : critique, urgent, normal, non urgent.
3. Il fixe la durée : 1 h sur place par défaut, modifiable.
4. Il saisit le code immeuble, l'adresse exacte, l'urgence, les contacts sur place, le contact du gestionnaire et le lien du mail s'il y en a un. Si le code existe dans Ragic, l'application remplit l'adresse, le syndic, le gestionnaire (mail, portable), l'assistant(e), le code porte, le contact loge et le contact CS. Tout reste modifiable.
5. L'application propose des créneaux compatibles avec l'agenda existant et une tournée à vélo cohérente, qui part de l'agence et y revient en fin de journée. Sur la carte, la tournée existante est en vert et l'ajout proposé en rouge.
6. L'utilisateur valide un ou plusieurs créneaux.
7. L'application prépare le mail : réponse dans le fil si la demande venait d'un mail, sinon nouveau mail au gestionnaire. Le rdv passe « En cours de validation ».
8. Dès qu'une réponse arrive (ou après validation manuelle pour un appel), le rdv est inscrit définitivement dans l'agenda.

## 3. Objectifs, hors périmètre, à éviter

- Objectifs : saisie rapide préremplie par Ragic ; créneaux justifiés (détour, délai) ; suivi clair jusqu'à confirmation.
- Hors périmètre : déplacer un rdv déjà réservé (jamais) ; l'agenda d'autres personnes ; le widget Android ; la reprise de l'historique Excel.
- À éviter absolument : envoyer un mail tout seul (brouillon uniquement) ; écrire dans l'agenda sans clic de l'utilisateur ; proposer un créneau hors des règles.

## 4. Règles de planification

| Urgence | Délai maximum |
|---|---|
| Critique | 48 h |
| Urgent | 1 semaine |
| Normal | 2 semaines |
| Non urgent | 3 semaines ou plus (recherche jusqu'à 6 semaines) |

- Du lundi au vendredi. Matin 8 h 30 – 12 h 30, après-midi 13 h 30 – 19 h. 2 à 3 rdv par demi-journée, jamais plus de 3.
- Sur site : jamais le lundi après-midi ni le vendredi après-midi.
- Lundi matin : réservé au bureau et aux urgences. Seul un rdv sur site critique peut y être proposé, en dernier recours (classé après tous les autres créneaux qui tiennent dans les 48 h).
- Visio : tous les jours ouvrés, y compris lundi matin, lundi après-midi et vendredi après-midi. Elle se fait depuis l'agence et compte comme un passage à l'agence dans la tournée.
- AG : soirée, 18 h – 22 h, 3 h par défaut.
- Départ et retour à l'agence, 47 avenue Mathurin Moreau (75019). Déplacements à vélo.
- Si aucun créneau ne tient dans le délai : message « Aucun créneau compatible sous 48 h, à arbitrer avec Rémi » et premiers créneaux au-delà, signalés hors délai.

### Calcul des créneaux
- Géolocalisation : Base Adresse Nationale (api-adresse.data.gouv.fr), résultats gardés en mémoire.
- Temps de trajet : itinéraires Google Maps (Routes API, vélo), en deux passes : tri rapide par estimation à vol d'oiseau (× 1,3, 15 km/h), puis vérification Google des 5 meilleurs candidats ; ces temps décident des 3 créneaux proposés.
- 5 min de marge par trajet, réglables. Cache des trajets 90 jours. Sans Google Maps (clé absente, quota, réseau) : retour à l'estimation, signalé « temps estimés ».
- Méthode : pour chaque jour ouvré du délai, insertion à chaque position de la tournée, vérification des heures avec trajets, mesure du détour ajouté.
- Classement : détour le plus faible, puis date la plus proche, avec préférence pour les demi-journées déjà entamées.
- Résultat : 3 créneaux, chacun avec détour, nombre de rdv dans la demi-journée, temps restant avant la date limite.
- Événements de l'agenda : rdv sur site (rose/bleu) = arrêt à l'adresse du champ Lieu, sinon du titre ; visio (violet) = passage à l'agence ; événement sans adresse lisible = bloque le temps sans changer la tournée.

## 5. Statuts

À planifier → Créneaux proposés → En cours de validation → Confirmé, plus Annulé.
- En cours de validation : chaque créneau proposé est inscrit comme « à confirmer » (bleu sur site, violet clair visio) ; l'application surveille le fil Gmail et affiche « Réponse reçue ».
- Confirmé : le créneau retenu passe en rose (sur site) ou violet foncé (visio) ; les autres sont supprimés.
- Annulé : tous les « à confirmer » de la demande sont supprimés.
- Description de l'événement confirmé : code immeuble, adresse, contacts, code porte, gestionnaire, lien du mail.
- Titre : `CODEIMMEUBLE — objet (arr.)`.

## 6. Écrans

Planning (semaine/jour + carte) ; Demandes (par statut, urgence, délai restant, « + Nouvelle demande ») ; Proposition (3 créneaux, carte vert/rouge, cases à cocher, « Préparer le mail ») ; Mail (aperçu, lien Gmail) ; Réglages (vélo, horaires, délais, modèle de mail).

## 7. Construction

- Electron Windows, nom AGOA RDV, dépôt agence-rt/agoa-rdv, icône carré rouge « RDV ». Catalogue du launcher, onglet APP TEST. Version augmentée à chaque mise à jour, Release, DEPLOIEMENTS.md.
- Ragic : clé du launcher ; lecture Immeubles (/agoa/3) par « code » ; demandes dans une nouvelle feuille « RDV ».
- Google : connexion propre (comme AGOA ML), droits gmail.modify et calendar.events, agenda agence@remithollet.fr.
- Couleurs : 4 rose sur site confirmé ; 3 violet foncé visio confirmée ; 1 violet clair visio à confirmer ; 9 bleu sur site à confirmer. Vide, 7 ou 9 lus comme sur site à confirmer.
- Carte : Leaflet + OpenStreetMap, tracé vélo Google ; bouton « Ouvrir dans Google Maps ».
- Google Maps : clé d'API (Routes API) saisie dans les Réglages, stockée chiffrée (DPAPI).
