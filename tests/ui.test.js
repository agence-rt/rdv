"use strict";
/* Interface : jsdom + faux window.agoa (aucun réseau, aucune carte Leaflet). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");
const { initApp } = require("../renderer/app.js");
const { mapsUrl, truncated, tipNode } = require("../renderer/map.js");

const NOW = new Date("2026-12-21T08:00:00.000Z");   // lundi 21 décembre 2026, 09:00 à Paris
const HTML = fs.readFileSync(path.join(__dirname, "..", "renderer", "index.html"), "utf8");
const place = { label: "7 avenue de Saint-Ouen", lat: 48.888, lon: 2.327, score: 0.95 };
const slot = (h, extra = {}) => ({ start: new Date(Date.UTC(2026, 11, 22, h, 0)), end: new Date(Date.UTC(2026, 11, 22, h + 1, 0)), dayKey: "2026-12-22", half: "am", insertAt: 1, detourMin: 12, nbDansDemiJournee: 2, horsDelai: false, source: "google", place, ...extra });
const req = (o = {}) => ({ id: "r1", code: "STOUEN7", adresse: "7 avenue de Saint-Ouen 75018 Paris", format: "site", urgence: "urgent", duree: 60, dateDemande: new Date("2026-12-18T09:00:00Z"), dateLimite: new Date("2026-12-28T09:00:00Z"), origine: "tel", lienMail: "", threadId: "", statut: "a_planifier", creneaux: [], retenu: null, events: {}, ...o });
const settings = () => ({
  rules: { agencyAddress: "47 avenue Mathurin Moreau 75019 Paris", am: { start: "08:30", end: "12:30" }, pm: { start: "13:30", end: "19:00" }, defaultDuration: 60, agMinutes: 180, nonUrgentSearchDays: 42,
    bike: { kmh: 15, coefficient: 1.3, marginMin: 5 }, delays: { critique: { hours: 48 }, urgent: { days: 7 }, normal: { days: 14 }, non_urgent: null } },
  mailTemplate: "Bonjour,\n{{creneaux}}"
});

function boot(over = {}) {
  const dom = new JSDOM(HTML.replace(/<script[^>]*><\/script>/g, ""), { pretendToBeVisual: true });
  const calls = [];
  const rec = (name, fn) => (...a) => { calls.push([name, ...a]); return Promise.resolve(fn ? fn(...a) : true); };
  const agoa = {
    state: rec("state", () => ({ google: true, ragic: true, mapsKey: true, champsManquants: [] })),
    lookup: rec("lookup", () => null), list: rec("list", () => []), checkReplies: rec("checkReplies", () => []),
    createRequest: rec("createRequest", (i) => req({ ...i, id: "r1" })),
    propose: rec("propose", () => ({ slots: [slot(9), slot(10), slot(14, { half: "pm" })], horsDelai: false, message: "" })),
    dayView: rec("dayView", () => ({ stops: [], polylineVerte: [[48.8786, 2.3772], [48.888, 2.327]], polylineRouge: null })),
    previewMail: rec("previewMail", () => ({ subject: "Rendez-vous — STOUEN7", body: "Bonjour,\n– mardi 22 décembre", to: ["durand@syndic.fr"], dansLeFil: false })),
    prepareMail: rec("prepareMail", () => ({ draftLink: "https://mail.google.com/mail/u/0/#drafts?compose=md1" })),
    confirm: rec("confirm"), cancel: rec("cancel"), setMapsKey: rec("setMapsKey"), signIn: rec("signIn"), signOut: rec("signOut"),
    getSettings: rec("getSettings", settings), saveSettings: rec("saveSettings", settings),
    updateRequest: rec("updateRequest", (id, p) => req({ id, ...p })),
    parseThreadLink: rec("parseThreadLink", () => null), recentThreads: rec("recentThreads", () => []),
    onReplies: (fn) => { agoa._push = fn; return () => {}; },
  };
  for (const [k, fn] of Object.entries(over)) agoa[k] = rec(k, fn);   // les surcharges sont journalisées aussi
  const mapCalls = [];
  const mapApi = { mapsUrl, truncated, create: () => ({}), drawDay: (m, d) => mapCalls.push(d), refresh: () => {} };
  const ctl = initApp(dom.window.document, agoa, { mapApi, now: () => NOW });
  const doc = dom.window.document, w = dom.window;
  const $ = (s) => doc.querySelector(s), $$ = (s) => [...doc.querySelectorAll(s)];
  const type = (sel, v, ev = "change") => { const e = $(sel); e.value = v; e.dispatchEvent(new w.Event(ev, { bubbles: true })); };
  const click = (sel) => { const e = typeof sel === "string" ? $(sel) : sel; e.dispatchEvent(new w.MouseEvent("click", { bubbles: true })); };
  const wait = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
  return { dom, doc, w, agoa, calls, mapCalls, $, $$, type, click, wait, ctl, ready: ctl.ready };
}

test("saisie du code : lookup remplit l'adresse et le gestionnaire", async () => {
  const t = boot({ lookup: async (c) => ({ code: c, adresse: "7 avenue de Saint-Ouen 75018", gestionnaire: "M. Durand", emailGest: "durand@syndic.fr", telGest: "0100000000", codePorte: "A1234", contactLoge: "Gardienne 0611111111", contactCS: "" }) });
  await t.ready;
  t.click('[data-view="form"]');
  t.type("#f-code", "STOUEN7");
  await t.wait();
  assert.equal(t.$("#f-adresse").value, "7 avenue de Saint-Ouen 75018");
  assert.equal(t.$("#f-gestionnaire").value, "M. Durand");
  assert.equal(t.$("#f-email-gest").value, "durand@syndic.fr");
  assert.equal(t.$("#f-code-porte").value, "A1234");
  assert.equal(t.$("#f-lookup-msg").textContent, "");
});

test("code inconnu : « Immeuble inconnu dans Ragic », saisie libre", async () => {
  const t = boot();
  await t.ready;
  t.click('[data-view="form"]');
  t.type("#f-code", "ZZZ9");
  await t.wait();
  assert.match(t.$("#f-lookup-msg").textContent, /Immeuble inconnu dans Ragic/);
  assert.equal(t.$("#f-adresse").disabled, false);
  t.type("#f-adresse", "1 rue de Test");
  assert.equal(t.$("#f-adresse").value, "1 rue de Test");
});

test("proposition : 3 cartes, « hors délai » et « temps estimés », clic = dayView + carte", async () => {
  const t = boot({ propose: async () => ({ slots: [slot(9, { horsDelai: true }), slot(10, { source: "estime" }), slot(14, { half: "pm" })], horsDelai: true, message: "" }) });
  await t.ready;
  t.click('[data-view="form"]');
  t.type("#f-code", "STOUEN7"); t.type("#f-adresse", "7 avenue de Saint-Ouen 75018 Paris");
  t.click("#btn-create");
  await t.wait(12);
  assert.equal(t.$$(".slot-card").length, 3);
  assert.equal(t.$$(".slot-card .badge-hors").length, 1);
  assert.match(t.$(".badge-hors").textContent, /hors délai/);
  assert.match(t.$$(".slot-card .badge-est")[0].textContent, /temps estimés/);
  assert.match(t.$(".slot-card").textContent, /\+12 min/);
  assert.match(t.$(".slot-card").textContent, /2 rdv/);
  t.calls.length = 0;
  t.click(t.$$(".slot-card")[1]);
  await t.wait(8);
  const dv = t.calls.find((c) => c[0] === "dayView");
  assert.ok(dv, "dayView appelé");
  assert.equal(dv[1], "2026-12-22");
  assert.equal(dv[3], "r1");
  assert.equal(t.mapCalls.length >= 1, true);
});

test("« Préparer le mail » désactivé tant qu'aucune case n'est cochée ; aperçu puis lien du brouillon", async () => {
  const t = boot();
  await t.ready;
  t.click('[data-view="form"]');
  t.type("#f-code", "STOUEN7"); t.type("#f-adresse", "7 avenue de Saint-Ouen 75018 Paris");
  t.click("#btn-create");
  await t.wait(12);
  assert.equal(t.$("#btn-prepare").disabled, true);
  const box = t.$$(".slot-check")[0];
  box.checked = true; box.dispatchEvent(new t.w.Event("change", { bubbles: true }));
  assert.equal(t.$("#btn-prepare").disabled, false);
  t.click("#btn-prepare");
  await t.wait(8);
  assert.match(t.$("#mail-subject").textContent, /Rendez-vous — STOUEN7/);
  assert.match(t.$("#mail-to").textContent, /durand@syndic\.fr/);
  assert.equal(t.calls.filter((c) => c[0] === "prepareMail").length, 0, "rien n'est créé avant le clic sur Créer le brouillon");
  t.click("#btn-draft");
  await t.wait(8);
  assert.equal(t.calls.filter((c) => c[0] === "prepareMail").length, 1);
  assert.equal(t.$("#draft-link").getAttribute("href"), "https://mail.google.com/mail/u/0/#drafts?compose=md1");
  assert.match(t.$("#draft-link").textContent, /Ouvrir le brouillon dans Gmail/);
});

test("badge « Réponse reçue » pour une demande renvoyée par checkReplies", async () => {
  const t = boot({
    list: async () => [req({ id: "r1", statut: "en_validation", threadId: "18c0ffee00000001", origine: "mail" }), req({ id: "r2", code: "AUTRE1", statut: "en_validation" })],
    checkReplies: async () => ["r1"]
  });
  await t.ready;
  t.click('[data-view="demandes"]');
  await t.wait();
  const rows = t.$$(".req-row");
  assert.equal(rows.length, 2);
  assert.match(rows.find((r) => r.dataset.id === "r1").textContent, /Réponse reçue/);
  assert.doesNotMatch(rows.find((r) => r.dataset.id === "r2").textContent, /Réponse reçue/);
  // push de la minuterie : r2 reçoit une réponse à son tour
  t.agoa._push(["r1", "r2"]);
  await t.wait();
  assert.equal(t.$$(".badge-reply").length, 2);
});

test("Réglages : la vitesse du vélo modifiée est transmise à saveSettings (utilisée par proposeSlots)", async () => {
  const t = boot();
  await t.ready;
  t.click('[data-view="reglages"]');
  await t.wait();
  assert.equal(t.$("#s-kmh").value, "15");
  t.type("#s-kmh", "18", "input");
  t.click("#btn-save-settings");
  await t.wait();
  const save = t.calls.find((c) => c[0] === "saveSettings");
  assert.ok(save);
  assert.equal(save[1].rules.bike.kmh, 18);
  assert.equal(save[1].rules.bike.coefficient, 1.3);
  assert.equal(save[1].rules.delays.critique.hours, 48);
  assert.equal(save[1].rules.delays.non_urgent, undefined);
});

test("Réglages : « Valeurs par défaut » demande la remise à zéro et recharge le formulaire", async () => {
  let kmh = 20;
  const t = boot({ getSettings: async () => { const s = settings(); s.rules.bike.kmh = kmh; return s; }, saveSettings: async (o) => { if (o.reset) kmh = 15; return settings(); } });
  await t.ready;
  t.click('[data-view="reglages"]');
  await t.wait();
  assert.equal(t.$("#s-kmh").value, "20");
  t.click("#btn-defaults");
  await t.wait(8);
  assert.deepEqual(t.calls.find((c) => c[0] === "saveSettings")[1], { reset: true });
  assert.equal(t.$("#s-kmh").value, "15");
});

test("lien Google Maps : agence → arrêts → agence, 9 étapes au plus, vélo", () => {
  const agence = "47 avenue Mathurin Moreau 75019 Paris";
  const stops = Array.from({ length: 12 }, (_v, i) => ({ kind: "site", place: { lat: 48.8 + i / 100, lon: 2.3, label: "x" + i } }));
  const url = mapsUrl(agence, stops);
  assert.ok(url.startsWith("https://www.google.com/maps/dir/?api=1&origin=" + encodeURIComponent(agence) + "&destination=" + encodeURIComponent(agence)));
  const wp = /&waypoints=([^&]*)/.exec(url)[1];
  assert.equal(wp.split("%7C").length, 9);
  assert.ok(url.endsWith("&travelmode=bicycling"));
  assert.doesNotMatch(mapsUrl(agence, []), /waypoints/);
  assert.doesNotMatch(mapsUrl(agence, [{ kind: "visio", place: { lat: 1, lon: 1 } }, { kind: "block", place: null }]), /waypoints/);
});

test("lien de mail non reconnu : le sélecteur des fils récents s'ouvre ; aucun faux identifiant", async () => {
  const t = boot({
    parseThreadLink: async (l) => (/^[0-9a-f]{16,}$/.test(l) ? l : null),
    recentThreads: async () => [{ id: "18c0ffee00000002", objet: "Demande de visite STOUEN7", from: "M. Durand <d@s.fr>", date: new Date("2026-12-18T10:00:00Z") }]
  });
  await t.ready;
  t.click('[data-view="form"]');
  t.type("#f-lien", "https://mail.google.com/mail/u/0/#inbox/FMfcgzQXabc");
  await t.wait();
  assert.equal(t.$$(".thread-pick").length, 1);
  assert.equal(t.$("#f-thread").value, "");
  t.click(t.$(".thread-pick"));
  await t.wait();
  assert.equal(t.$("#f-thread").value, "18c0ffee00000002");
  t.type("#f-lien", "18c0ffee00000003");
  await t.wait();
  assert.equal(t.$("#f-thread").value, "18c0ffee00000003");
  assert.equal(t.$(".thread-pick"), null);
});

test("annuler une demande confirmée : fenêtre de confirmation dans l'application, rien avant le « oui »", async () => {
  const t = boot({ list: async () => [req({ id: "r9", statut: "confirme", events: { "2026-12-22T09:00:00.000Z": "ev1" } })] });
  await t.ready;
  t.click('[data-view="demandes"]');
  await t.wait();
  t.click(t.$(".btn-cancel"));
  await t.wait();
  assert.ok(t.$("#modal-ok"), "fenêtre de confirmation");
  assert.equal(t.calls.filter((c) => c[0] === "cancel").length, 0);
  t.click("#modal-no");
  await t.wait();
  assert.equal(t.calls.filter((c) => c[0] === "cancel").length, 0);
  t.click(t.$(".btn-cancel"));
  await t.wait();
  t.click("#modal-ok");
  await t.wait(8);
  assert.deepEqual(t.calls.find((c) => c[0] === "cancel"), ["cancel", "r9"]);
});

test("erreur d'un appel : message français dans une notification, boutons réactivés", async () => {
  const t = boot({ propose: async () => { throw Object.assign(new Error("Adresse non reconnue : corrigez-la"), { code: "not_found" }); } });
  await t.ready;
  t.click('[data-view="form"]');
  t.type("#f-code", "STOUEN7"); t.type("#f-adresse", "xxxx");
  t.click("#btn-create");
  await t.wait(12);
  assert.match(t.$("#toast").textContent, /Adresse non reconnue : corrigez-la/);
  assert.equal(t.$("#btn-create").disabled, false);
});

test("planning : semaine du lundi au vendredi, événements aux couleurs de l'agenda", async () => {
  const stops = [{ id: "e1", start: new Date("2026-12-22T09:00:00Z"), end: new Date("2026-12-22T10:00:00Z"), kind: "site", place, colorId: "4", title: "STOUEN7 — visite" }];
  const t = boot({ dayView: async (k) => ({ stops: k === "2026-12-22" ? stops : [], polylineVerte: [[48.8786, 2.3772], [48.888, 2.327], [48.8786, 2.3772]], polylineRouge: null }) });
  await t.ready;
  await t.wait(10);
  assert.equal(t.$$(".day-col").length, 5);
  assert.deepEqual(t.calls.filter((c) => c[0] === "dayView").map((c) => c[1]), ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"]);
  const ev = t.$(".cal-event");
  assert.equal(ev.dataset.color, "4");
  assert.match(ev.textContent, /STOUEN7 — visite/);
});

test("infobulle de carte : un titre d'agenda est du texte, jamais du HTML", () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  globalThis.document = dom.window.document;
  try {
    const n = tipNode("<img src=x onerror=1>");
    assert.equal(n.textContent, "<img src=x onerror=1>");
    assert.equal(n.querySelector("img"), null);
    assert.equal(n.children.length, 0);
  } finally { delete globalThis.document; }
});

test("lien Google Maps : truncated() signale les arrêts au-delà de 9", () => {
  const mk = (n) => Array.from({ length: n }, (_v, i) => ({ kind: "site", place: { lat: 48 + i, lon: 2 } }));
  assert.equal(truncated(mk(9)), 0);
  assert.equal(truncated(mk(12)), 3);
});

test("propose échoue après création : formulaire de modification avec l'erreur près de l'adresse ; renvoi = updateRequest puis propose", async () => {
  let fail = true;
  const t = boot({
    propose: async () => { if (fail) throw Object.assign(new Error("Adresse non reconnue : corrigez-la"), { code: "not_found" }); return { slots: [slot(9), slot(10), slot(14)], horsDelai: false, message: "" }; }
  });
  await t.ready;
  t.click('[data-view="form"]');
  t.type("#f-code", "STOUEN7"); t.type("#f-adresse", "xxxx");
  t.click("#btn-create");
  await t.wait(12);
  assert.match(t.$("#f-adresse-err").textContent, /Adresse non reconnue : corrigez-la/);
  assert.match(t.$("#f-title").textContent, /Modifier la demande STOUEN7/);
  assert.equal(t.$("#f-adresse").value, "xxxx");
  assert.equal(t.calls.filter((c) => c[0] === "createRequest").length, 1);
  fail = false;
  t.type("#f-adresse", "7 avenue de Saint-Ouen 75018 Paris");
  t.click("#btn-create");
  await t.wait(12);
  assert.equal(t.calls.filter((c) => c[0] === "createRequest").length, 1, "pas de doublon");
  const up = t.calls.find((c) => c[0] === "updateRequest");
  assert.equal(up[1], "r1");
  assert.equal(up[2].adresse, "7 avenue de Saint-Ouen 75018 Paris");
  assert.equal(t.$$(".slot-card").length, 3);
});

test("« Modifier » sur une demande à planifier : formulaire prérempli, updateRequest appelé", async () => {
  const t = boot({ list: async () => [req({ id: "r5", adresse: "adresse fausse", statut: "a_planifier" }), req({ id: "r6", statut: "confirme" })] });
  await t.ready;
  t.click('[data-view="demandes"]');
  await t.wait();
  assert.equal(t.$$(".btn-edit").length, 1, "pas de Modifier sur une demande confirmée");
  t.click(t.$(".btn-edit"));
  await t.wait();
  assert.equal(t.$("#f-adresse").value, "adresse fausse");
  assert.equal(t.$("#f-code").readOnly, true);
  t.type("#f-adresse", "7 avenue de Saint-Ouen 75018 Paris");
  t.click("#btn-create");
  await t.wait(12);
  assert.equal(t.calls.find((c) => c[0] === "updateRequest")[1], "r5");
  assert.equal(t.calls.filter((c) => c[0] === "propose").length, 1);
});
