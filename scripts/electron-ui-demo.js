"use strict";
/* Essai visuel (Linux : AGOA_INSECURE_VAULT=1 xvfb-run -a npx electron --no-sandbox scripts/electron-ui-demo.js, AGOA_SHOT_DIR=dossier).
   Remplace les méthodes de Services par de fausses données, ouvre la vraie fenêtre et enregistre des captures des écrans. Rien n'est écrit ailleurs. */
const { app } = require("electron");
const fs = require("fs"); const os = require("os"); const path = require("path");
const out = process.env.AGOA_SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "agoa-shot-"));
fs.mkdirSync(out, { recursive: true });
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "agoa-ud-")));
process.env.AGOA_NO_SPLASH = "1";

const { Services } = require("../src/services");
const P = Services.prototype;
const day = (d, h, m = 0) => new Date(Date.UTC(2026, 11, d, h - 1, m));
const lieu = (label, lat, lon) => ({ label, lat, lon, score: 0.95 });
const AG = lieu("47 avenue Mathurin Moreau 75019 Paris", 48.8786, 2.3772);
const SO = lieu("7 avenue de Saint-Ouen 75018 Paris", 48.8880, 2.3270);
const CO = lieu("12 rue de Constantinople 75008 Paris", 48.8810, 2.3200);
const VO = lieu("46 boulevard Voltaire 75011 Paris", 48.8630, 2.3790);
const stop = (id, d, h1, h2, kind, place, colorId, title) => ({ id, start: day(d, h1), end: day(d, h2), kind, place, colorId, title });
const STOPS = {
  "2026-12-21": [stop("a", 21, 9, 11, "visio", AG, "3", "Visio ASMAR (bureau)")],
  "2026-12-22": [stop("b", 22, 9, 10, "site", VO, "4", "VOLTAIRE46 — étanchéité"), stop("c", 22, 14, 15, "site", CO, "9", "CONSTANTINOPLE12 — marquise")],
  "2026-12-23": [stop("d", 23, 0, 0, "allday", null, "", "Congés")],
  "2026-12-24": [stop("e", 24, 10, 11, "visio", AG, "1", "Visio PAJOL83"), stop("f", 24, 15, 16, "site", SO, "4", "STOUEN7 — réunion")]
};
const line = (...pts) => pts.map((p) => [p.lat, p.lon]);
const slot = (d, h, extra) => ({ start: day(d, h), end: day(d, h + 1), dayKey: "2026-12-" + d, half: h < 13 ? "am" : "pm", insertAt: 1, detourMin: 12, nbDansDemiJournee: 2, horsDelai: false, source: "google", place: SO, ...extra });
const REQ = { id: "r1", code: "STOUEN7", adresse: SO.label, format: "site", urgence: "urgent", duree: 60, dateDemande: day(18, 9), dateLimite: day(28, 9), origine: "mail", lienMail: "", threadId: "18c0ffee00000001", statut: "a_planifier", creneaux: [], retenu: null, events: {} };
const SLOTS = [slot(22, 11), slot(23, 15, { half: "pm", detourMin: 18, nbDansDemiJournee: 1 }), slot(24, 9, { detourMin: 25, horsDelai: true, source: "estime" })];
const SETTINGS = { rules: { agencyAddress: AG.label, am: { start: "08:30", end: "12:30" }, pm: { start: "13:30", end: "19:00" }, defaultDuration: 60, agMinutes: 180, nonUrgentSearchDays: 42, bike: { kmh: 15, coefficient: 1.3, marginMin: 5 }, delays: { critique: { hours: 48 }, urgent: { days: 7 }, normal: { days: 14 }, non_urgent: null } }, mailTemplate: "Bonjour,\n\n{{creneaux}}\n\nBien cordialement," };
Object.assign(P, {
  state: async () => ({ google: true, ragic: true, mapsKey: false, champsManquants: [] }),
  lookup: async () => null,
  list: async () => [{ ...REQ, statut: "proposes", creneaux: SLOTS }, { ...REQ, id: "r2", code: "VOLTAIRE46", urgence: "critique", statut: "en_validation", creneaux: SLOTS, events: { [SLOTS[0].start.toISOString()]: "ev1" }, dateLimite: day(23, 9) }],
  createRequest: async () => REQ,
  propose: async () => ({ slots: SLOTS, horsDelai: false, message: "" }),
  dayView: async (k, s) => {
    const stops = STOPS[k] || [];
    const pts = stops.filter((x) => x.kind === "site").map((x) => x.place);
    return { stops, polylineVerte: line(AG, ...pts, AG), polylineRouge: s ? line(AG, SO, pts[0] || AG) : null };
  },
  previewMail: async () => ({ subject: "Re: Demande de visite STOUEN7", to: ["durand@syndic.fr"], dansLeFil: true, body: "Bonjour,\n\nNous vous proposons une visite sur place pour l'immeuble situé au 7 avenue de Saint-Ouen 75018 Paris, sur l'un des créneaux suivants :\n– mardi 22 décembre, 11 h 00 – 12 h 00\n– mercredi 23 décembre, 15 h 00 – 16 h 00\n\nMerci de nous indiquer le créneau qui vous convient.\n\nBien cordialement,\nAgence Rémi Thollet Architecte" }),
  prepareMail: async () => ({ draftLink: "https://mail.google.com/mail/u/0/#drafts?compose=md1" }),
  checkReplies: async () => ["r2"], getSettings: async () => SETTINGS, saveSettings: async () => SETTINGS,
  parseThreadLink: (l) => null, recentThreads: async () => [], startReplyTimer: async () => {}
});
require("../main.js");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
app.on("browser-window-created", (_e, win) => {
  win.webContents.once("did-finish-load", async () => {
    const js = (c) => win.webContents.executeJavaScript(c);
    const shot = async (name) => { await wait(900); fs.writeFileSync(path.join(out, name + ".png"), (await win.webContents.capturePage()).toPNG()); console.log("SHOT", name); };
    try {
      win.setSize(1440, 900); await wait(1500);
      if (!(await js(`document.querySelector('#cal-label').textContent`)).startsWith("21")) await js(`document.querySelector('#cal-next').click()`);   // semaine des données factices
      await wait(800); await shot("planning");
      await js(`document.querySelector('[data-view="demandes"]').click()`); await wait(800); await shot("demandes");
      await js(`document.querySelector('.btn-view').click()`); await wait(1500);
      await js(`document.querySelectorAll('.slot-check')[0].click(); document.querySelectorAll('.slot-check')[1].click()`);
      await shot("proposition");
      await js(`document.querySelector('#btn-prepare').click()`); await wait(1000); await shot("mail");
      await js(`document.querySelector('#btn-draft').click()`); await wait(800); await shot("mail-brouillon");
      await js(`document.querySelector('[data-view="reglages"]').click()`); await wait(800); await shot("reglages");
      app.exit(0);
    } catch (e) { console.error("DEMO-ERR", e); app.exit(3); }
  });
});
