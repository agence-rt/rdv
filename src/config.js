"use strict";
/* Configuration de AGOA RDV. Les feuilles et champs Ragic sont retrouvés par leur LIBELLÉ exact (schéma de l'API Ragic) :
   ne pas renommer un champ dans Ragic sans modifier ce fichier.
   Le chemin de la feuille RDV est à ajuster ici ou par la variable AGOA_RDV_PATH (ex. /rendez-vous/11). */

module.exports = {
  appName: "AGOA RDV",
  calendarId: "agence@remithollet.fr",
  mailbox: "agence@remithollet.fr",
  allowedDomain: "remithollet.fr",
  timeZone: "Europe/Paris",
  googleScopes: ["openid", "email", "profile", "https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/calendar.events"],
  rules: {
    agencyAddress: "47 avenue Mathurin Moreau 75019 Paris",
    workdays: [1, 2, 3, 4, 5],                       // lundi → vendredi (0 = dimanche)
    am: { start: "08:30", end: "12:30" },
    pm: { start: "13:30", end: "19:00" },
    soir: { start: "18:00", end: "22:00" },          // assemblées générales
    maxPerHalfDay: 3,
    agMinutes: 180,
    defaultDuration: 60,
    delays: { critique: { hours: 48 }, urgent: { days: 7 }, normal: { days: 14 }, non_urgent: null },
    nonUrgentSearchDays: 42,
    bike: { kmh: 15, coefficient: 1.3, marginMin: 5 },
    travelCacheDays: 90
  },
  /* valeurs lisibles stockées dans Ragic ↔ codes internes */
  labels: {
    format: { site: "Sur site", visio: "Visio", ag: "AG" },
    urgence: { critique: "Critique", urgent: "Urgent", normal: "Normal", non_urgent: "Non urgent" },
    statut: { a_planifier: "À planifier", proposes: "Créneaux proposés", en_validation: "En cours de validation", confirme: "Confirmé", annule: "Annulé" },
    origine: { mail: "Mail", tel: "Téléphone" }
  },
  /* couleurs Google Agenda (colorId) */
  colors: { siteConfirme: "4", visioConfirmee: "3", visioAConfirmer: "1", siteAConfirmer: "9" },
  ragic: {
    apname: "agoa",
    hosts: ["www.ragic.com", "eu2.ragic.com", "na3.ragic.com", "ap5.ragic.com"],
    boolTrue: "Yes", boolFalse: "",
    rdv: {
      path: process.env.AGOA_RDV_PATH || "/rendez-vous/11",
      fields: {
        code: "Code immeuble", adresse: "Adresse", format: "Format", urgence: "Urgence", duree: "Durée", dateDemande: "Date demande",
        dateLimite: "Date limite", origine: "Origine", lienMail: "Lien mail", threadId: "Thread ID",
        contacts: "Contacts sur place", gestionnaire: "Gestionnaire", emailGest: "E-mail gestionnaire", telGest: "Téléphone gestionnaire", codePorte: "Code porte",
        statut: "Statut", creneaux: "Créneaux proposés", retenu: "Créneau retenu", events: "Événements Google", draftId: "Brouillon ID",
        messagesAuBrouillon: "Messages au brouillon", saisiPar: "Saisi par", notes: "Notes",
        objet: "Objet"
      },
      /* champs facultatifs : absents de la feuille, ils ne sont ni signalés manquants ni écrits (« Objet » : titre de l'événement) */
      optional: ["objet"]
    },
    /* feuille existante, en lecture */
    immeubles: {
      path: "/agoa/3",
      fields: { code: { label: "code" }, syndic: { label: "syndic" }, emailGest: { label: "E-mail gestionnaire", optional: true } },
      /* identifiants réels des champs de la feuille Immeubles (lecture) */
      ids: {
        code: 1000020, adresse: 1000021, codePostal: 1000833, syndic: 1000035, gestionnaire: 1000036, telGest: 1000906, emailGest: 1000850,
        assistante: 1000037, telAssist: 1000907, emailAssist: 1000851, codePorte: 1000038, contactLoge: 1000039, contactCS: 1000040
      }
    }
  }
};
