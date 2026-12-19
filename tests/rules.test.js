"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { deadline, searchEnd, halfDays, isWorkday, colorFor, kindFromColor, parisDate } = require("../src/rules");

const iso = (d) => d.toISOString();
const lundi = parisDate(2026, 12, 21, 0, 0), mardi = parisDate(2026, 12, 22, 0, 0);
const vendredi = parisDate(2026, 12, 25, 0, 0), samedi = parisDate(2026, 12, 26, 0, 0);

test("parisDate : heure d'hiver (UTC+1) et d'été (UTC+2)", () => {
  assert.equal(iso(parisDate(2026, 12, 21, 8, 30)), "2026-12-21T07:30:00.000Z");
  assert.equal(iso(parisDate(2026, 7, 1, 8, 30)), "2026-07-01T06:30:00.000Z");
});

test("deadline : 48 h, 7 jours, 14 jours, aucune pour non_urgent", () => {
  const d = parisDate(2026, 12, 21, 10, 0);
  assert.equal(iso(deadline("critique", d)), iso(parisDate(2026, 12, 23, 10, 0)));
  assert.equal(iso(deadline("urgent", d)), iso(parisDate(2026, 12, 28, 10, 0)));
  assert.equal(iso(deadline("normal", d)), iso(parisDate(2027, 1, 4, 10, 0)));
  assert.equal(deadline("non_urgent", d), null);
});

test("deadline : jours calendaires à heure murale constante à travers le changement d'heure", () => {
  const d = parisDate(2026, 3, 25, 10, 0);   // passage à l'heure d'été le 29 mars
  assert.equal(iso(deadline("urgent", d)), iso(parisDate(2026, 4, 1, 10, 0)));
});

test("searchEnd : date limite, ou +42 jours pour non_urgent", () => {
  const d = parisDate(2026, 12, 21, 10, 0);
  assert.equal(iso(searchEnd("non_urgent", d)), iso(parisDate(2027, 2, 1, 10, 0)));
  assert.equal(iso(searchEnd("urgent", d)), iso(parisDate(2026, 12, 28, 10, 0)));
});

test("deadline : urgence inconnue refusée", () => {
  assert.throws(() => deadline("bof", new Date()), /Urgence inconnue/);
});

test("halfDays site : lundi vide sauf critique (matin, dernier recours)", () => {
  assert.deepEqual(halfDays(lundi, "site", "normal"), []);
  assert.deepEqual(halfDays(lundi, "site"), []);
  const h = halfDays(lundi, "site", "critique");
  assert.equal(h.length, 1);
  assert.equal(h[0].half, "am"); assert.equal(h[0].dernierRecours, true);
  assert.equal(iso(h[0].start), iso(parisDate(2026, 12, 21, 8, 30)));
  assert.equal(iso(h[0].end), iso(parisDate(2026, 12, 21, 12, 30)));
});

test("halfDays visio : matin et après-midi tous les jours ouvrés", () => {
  for (const j of [lundi, mardi, vendredi]) {
    const h = halfDays(j, "visio");
    assert.deepEqual(h.map((x) => x.half), ["am", "pm"]);
    assert.equal(h[0].dernierRecours, undefined);
  }
  const h = halfDays(lundi, "visio");
  assert.equal(iso(h[0].start), iso(parisDate(2026, 12, 21, 8, 30)));
  assert.equal(iso(h[0].end), iso(parisDate(2026, 12, 21, 12, 30)));
  assert.equal(iso(h[1].start), iso(parisDate(2026, 12, 21, 13, 30)));
  assert.equal(iso(h[1].end), iso(parisDate(2026, 12, 21, 19, 0)));
});

test("halfDays site : mardi à jeudi matin et après-midi, sans dernier recours", () => {
  const h = halfDays(mardi, "site", "normal");
  assert.deepEqual(h.map((x) => x.half), ["am", "pm"]);
  assert.ok(h.every((x) => x.dernierRecours === undefined));
  assert.equal(iso(h[1].end), iso(parisDate(2026, 12, 22, 19, 0)));
});

test("halfDays site : vendredi matin seulement (le 25/12 n'est pas traité comme férié)", () => {
  const h = halfDays(vendredi, "site");
  assert.deepEqual(h.map((x) => x.half), ["am"]);
});

test("halfDays ag : soirée 18:00–22:00", () => {
  const h = halfDays(mardi, "ag");
  assert.equal(h.length, 1);
  assert.equal(h[0].half, "soir");
  assert.equal(iso(h[0].start), iso(parisDate(2026, 12, 22, 18, 0)));
  assert.equal(iso(h[0].end), iso(parisDate(2026, 12, 22, 22, 0)));
});

test("halfDays : week-end vide, tous formats", () => {
  for (const f of ["site", "visio", "ag"]) assert.deepEqual(halfDays(samedi, f, "critique"), []);
  assert.equal(isWorkday(samedi), false);
  assert.equal(isWorkday(lundi), true);
});

test("halfDays : un instant dans la journée de Paris désigne bien ce jour", () => {
  // 23:30 à Paris le dimanche 20/12 = 22:30 UTC : toujours dimanche
  assert.deepEqual(halfDays(parisDate(2026, 12, 20, 23, 30), "visio"), []);
  assert.equal(halfDays(parisDate(2026, 12, 22, 23, 30), "visio").length, 2);
});

test("couleurs Google Agenda", () => {
  assert.equal(colorFor("site", true), "4");
  assert.equal(colorFor("site", false), "9");
  assert.equal(colorFor("visio", true), "3");
  assert.equal(colorFor("visio", false), "1");
});

test("kindFromColor : vide, 7 et 9 = sur site ; 3 et 1 = visio", () => {
  for (const c of ["", "7", "9", undefined, "4"]) assert.equal(kindFromColor(c), "site");
  for (const c of ["3", "1"]) assert.equal(kindFromColor(c), "visio");
});

test("règles fournies (réglages) : délais, recherche non urgente et horaires de demi-journée", () => {
  const config = require("../src/config");
  const R = { ...config.rules, delays: { ...config.rules.delays, urgent: { days: 10 } }, am: { start: "09:00", end: "12:00" }, nonUrgentSearchDays: 21 };
  const d = parisDate(2026, 12, 21, 10, 0);
  assert.equal(iso(deadline("urgent", d, R)), iso(parisDate(2026, 12, 31, 10, 0)));
  assert.equal(iso(searchEnd("urgent", d, R)), iso(parisDate(2026, 12, 31, 10, 0)));
  assert.equal(iso(searchEnd("non_urgent", d, R)), iso(parisDate(2027, 1, 11, 10, 0)));
  const [am] = halfDays(mardi, "site", "normal", R);
  assert.equal(iso(am.start), iso(parisDate(2026, 12, 22, 9, 0)));
  assert.equal(iso(am.end), iso(parisDate(2026, 12, 22, 12, 0)));
  assert.equal(iso(halfDays(mardi, "site", "normal")[0].start), iso(parisDate(2026, 12, 22, 8, 30)), "défaut inchangé");
});
