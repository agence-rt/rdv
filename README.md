# AGOA RDV — propositions de rendez-vous et tournée à vélo

Application Windows (Electron) de l'agence Rémi Thollet Architecte : à partir d'une demande de rdv (mail ou appel), elle propose 3 créneaux
compatibles avec l'agenda de Rémi et sa tournée à vélo (temps Google Maps), prépare le brouillon de réponse dans Gmail, puis inscrit et confirme le rdv dans Google Agenda.

- **Spécification** : `docs/conception.md` ; **plan** : `docs/superpowers/plans/`.
- **Données** : base Ragic `agoa`, feuille RDV (chemin par défaut `/rendez-vous/11`, ou variable `AGOA_RDV_PATH`) ; immeubles : `/agoa/3`.
- **Connexions** : clé Ragic fournie par le lanceur AGOA (`AGOA_RAGIC_*` ou `C:\AGOA\_connexions\connexions.dat`) ; compte Google `@remithollet.fr` ; clé Google Maps dans le coffre local (`maps_key`).
- **Aucun mail n'est envoyé** : seulement des brouillons. Aucune écriture dans l'agenda sans clic.

## Développement

```
npm install
npm test        # tests Node, sans réseau
npm start       # lance l'application
npm run icons   # régénère build/icon.png et icon.ico
npm run dist    # installateur Windows (NSIS)
```

À chaque mise à jour : augmenter `version` dans `package.json`, ajouter une ligne dans `DEPLOIEMENTS.md`, publier une Release (workflow `build.yml`).
Identifiants OAuth : `resources/google-client.json` (modèle : `google-client.example.json`) ou secrets `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` du dépôt.
