"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { proposeSlots, detour, dayKey } = require("../src/planner");
const { parisDate } = require("../src/rules");
const { rules } = require("../src/config");

/* Lieux fictifs ; trajet fixe : 15 min entre deux lieux différents, 0 pour un même lieu. */
const place = (label, lat, lon) => ({ label, lat, lon, score: 1 });
const agence = place("Agence", 48.8790, 2.3770);
const X = place("Immeuble demandé", 48.8600, 2.3500);
const A = place("A", 48.8500, 2.3000);
const B = place("B", 48.8400, 2.3100);
const C = place("C", 48.8300, 2.3200);
const meme = (a, b) => a.lat === b.lat && a.lon === b.lon;
const travel = async (a, b) => (meme(a, b) ? 0 : 15);
const double = async (a, b) => 2 * (await travel(a, b));

const at = (d, hh, mm = 0) => parisDate(2026, 12, d, hh, mm);   // décembre 2026 : lundi 21, mardi 22…
let n = 0;
const stop = (kind, start, end, p = null) => ({ id: "ev" + ++n, start, end, kind, place: p, colorId: "", title: kind });
const allday = (from, toExcl) => ({ id: "ev" + ++n, start: new Date(from + "T00:00:00Z"), end: new Date(toExcl + "T00:00:00Z"), kind: "allday", place: null, colorId: "", title: "Congés" });
function byDay(stops) {
  const m = new Map();
  for (const s of stops) { const k = dayKey(s.kind === "allday" ? new Date(s.start.getTime() + 12 * 3600e3) : s.start); (m.get(k) || m.set(k, []).get(k)).push(s); }
  return m;
}
const req = (o) => Object.assign({ format: "site", urgence: "normal", duree: 60 }, o);
const run = (o) => proposeSlots(Object.assign({ place: X, stopsByDay: new Map(), travel, agence, rules }, o, { request: req(Object.assign({ dateDemande: o.now }, o.request)) }));
const iso = (d) => d.toISOString();
const halfKey = (s) => s.dayKey + "/" + s.half;

test("detour : p→x→n − p→n", async () => {
  assert.equal(await detour(agence, agence, X, travel), 30);
  assert.equal(await detour(A, agence, A, travel), 0);
  assert.equal(await detour(A, B, X, travel), 15);
});

test("mardi vide, sur site normal : premier créneau mardi 09:00, détour 30", async () => {
  const r = await run({ now: at(21, 6) });
  assert.equal(r.horsDelai, false); assert.equal(r.message, null);
  const s = r.slots[0];
  assert.equal(iso(s.start), iso(at(22, 9))); assert.equal(iso(s.end), iso(at(22, 10)));
  assert.equal(s.dayKey, "2026-12-22"); assert.equal(s.half, "am");
  assert.equal(s.detourMin, 30); assert.equal(s.insertAt, 1); assert.equal(s.nbDansDemiJournee, 1);
  assert.equal(s.horsDelai, false); assert.equal(s.source, "estime");
});

test("lundi : aucun créneau sur site (normal) ; la visio est permise matin et après-midi", async () => {
  const site = await run({ now: at(20, 10) });
  assert.ok(site.slots.length > 0);
  assert.ok(site.slots.every((s) => s.dayKey !== "2026-12-21"));
  const visio = await run({ now: at(20, 10), place: agence, request: { format: "visio" } });
  const lundi = visio.slots.filter((s) => s.dayKey === "2026-12-21").map((s) => s.half);
  assert.deepEqual(lundi, ["am", "pm"]);
  assert.equal(iso(visio.slots[0].start), iso(at(21, 8, 30)));   // pas de trajet, pas de marge
  assert.equal(visio.slots[0].detourMin, 0);
});

test("critique demandé dimanche : mardi matin avant lundi matin (dernier recours), même avec un plus grand détour", async () => {
  const stops = byDay([stop("site", at(21, 10), at(21, 11), X)]);   // lundi : détour 0 possible
  const r = await run({ now: at(20, 10), request: { urgence: "critique" }, stopsByDay: stops });
  assert.equal(r.horsDelai, false);
  assert.equal(r.slots[0].dayKey, "2026-12-22"); assert.equal(r.slots[0].detourMin, 30);
  const lundi = r.slots.find((s) => s.dayKey === "2026-12-21");
  assert.ok(lundi); assert.equal(lundi.dernierRecours, true); assert.equal(lundi.detourMin, 0);
  assert.equal(r.slots[0].dernierRecours, undefined);
});

test("critique : le lundi matin n'est premier que si rien d'autre ne tient dans les 48 h", async () => {
  // demande dimanche 08:00 → limite mardi 08:00 : mardi est hors délai
  const r = await run({ now: at(20, 8), request: { urgence: "critique" } });
  assert.equal(r.horsDelai, false);
  assert.ok(r.slots.length >= 1);
  assert.ok(r.slots.every((s) => s.dayKey === "2026-12-21" && s.dernierRecours === true));
});

test("demi-journée avec 3 rdv : aucun créneau dans cette demi-journée", async () => {
  const stops = byDay([stop("site", at(22, 8, 30), at(22, 9), A), stop("site", at(22, 9, 30), at(22, 10), B), stop("visio", at(22, 10, 30), at(22, 11), agence)]);
  const r = await run({ now: at(21, 6), stopsByDay: stops, count: 3 });
  assert.ok(r.slots.length > 0);
  assert.ok(!r.slots.some((s) => s.dayKey === "2026-12-22" && s.half === "am"));
  assert.ok(r.slots.some((s) => s.dayKey === "2026-12-22" && s.half === "pm"));
});

test("arrêt 10:00–11:00 au même lieu : créneau à 11:00, détour 0, classé avant un jour vide", async () => {
  const stops = byDay([stop("site", at(22, 10), at(22, 11), X)]);
  const r = await run({ now: at(22, 7, 30), stopsByDay: stops });   // au plus tôt 09:30 : 09:30–10:30 chevauche
  const s = r.slots[0];
  assert.equal(iso(s.start), iso(at(22, 11))); assert.equal(s.detourMin, 0);
  assert.equal(s.nbDansDemiJournee, 2); assert.equal(s.insertAt, 2);
  const vide = r.slots.findIndex((x) => x.dayKey === "2026-12-23");
  assert.ok(vide === -1 || vide > 0);
});

test("critique vendredi 18/12 17:00, agenda plein jusqu'au mercredi : hors délai et message", async () => {
  const stops = byDay([allday("2026-12-21", "2026-12-23")]);
  const r = await run({ now: at(18, 17), request: { urgence: "critique" }, stopsByDay: stops });
  assert.equal(r.horsDelai, true);
  assert.equal(r.message, "Aucun créneau compatible sous 48 h — à arbitrer avec Rémi");
  assert.ok(r.slots.length > 0);
  assert.equal(r.slots[0].dayKey, "2026-12-23");
  assert.ok(r.slots.every((s) => s.horsDelai === true));
});

test("message hors délai : « 1 semaine » pour urgent, « 2 semaines » pour normal", async () => {
  const plein = (to) => byDay([allday("2026-12-21", to)]);
  const u = await run({ now: at(20, 10), request: { urgence: "urgent" }, stopsByDay: plein("2027-01-04") });
  assert.equal(u.message, "Aucun créneau compatible sous 1 semaine — à arbitrer avec Rémi");
  const nn = await run({ now: at(20, 10), request: { urgence: "normal" }, stopsByDay: plein("2027-01-09") });
  assert.equal(nn.message, "Aucun créneau compatible sous 2 semaines — à arbitrer avec Rémi");
  assert.equal(nn.horsDelai, true);
});

test("jour avec un arrêt allday : aucun créneau ce jour-là", async () => {
  const r = await run({ now: at(21, 6), stopsByDay: byDay([allday("2026-12-22", "2026-12-23")]) });
  assert.ok(r.slots.length > 0);
  assert.ok(r.slots.every((s) => s.dayKey !== "2026-12-22"));
  assert.equal(r.slots[0].dayKey, "2026-12-23");
});

test("allday sur 2 jours (clé du premier jour seulement) : les deux jours sont bloqués, pas le suivant", async () => {
  const r = await run({ now: at(21, 6), stopsByDay: byDay([allday("2026-12-22", "2026-12-24")]) });
  assert.ok(r.slots.every((s) => s.dayKey !== "2026-12-22" && s.dayKey !== "2026-12-23"));
  assert.equal(r.slots[0].dayKey, "2026-12-24");
});

test("AG le jeudi : créneau de 18:00 à 21:00, demi-journée « soir »", async () => {
  const r = await run({ now: at(24, 8), request: { format: "ag", duree: 180 } });
  const s = r.slots[0];
  assert.equal(iso(s.start), iso(at(24, 18))); assert.equal(iso(s.end), iso(at(24, 21)));
  assert.equal(s.half, "soir"); assert.equal(s.detourMin, 30);
});

test("AG : pas de candidat un soir où un arrêt commence après 18:00", async () => {
  const stops = byDay([stop("ag", at(24, 18, 30), at(24, 21), null)]);
  const r = await run({ now: at(24, 8), request: { format: "ag", duree: 180 }, stopsByDay: stops });
  assert.ok(r.slots.every((s) => s.dayKey !== "2026-12-24"));
});

test("arrêt block 10:00–11:00 : aucun créneau ne le chevauche, tournée inchangée", async () => {
  const blk = stop("block", at(22, 10), at(22, 11), null);
  const r = await run({ now: at(22, 7, 30), stopsByDay: byDay([blk]) });
  const s = r.slots[0];
  assert.equal(iso(s.start), iso(at(22, 11, 30)));   // départ après le blocage (11:00 + 15 + 5), arrondi
  assert.equal(s.detourMin, 30); assert.equal(s.insertAt, 1); assert.equal(s.nbDansDemiJournee, 2);   // block couleur site = rdv
  for (const x of r.slots) assert.ok(x.end <= blk.start || x.start >= blk.end);
});

test("refine (temps doublés) : vérifications refaites, classement recalculé, source google", async () => {
  // mardi : A 09:00–10:00 puis B 11:50–12:20. Entre les deux : 10:30–11:30 tient à 15 min, plus à 30 min.
  const stops = byDay([stop("site", at(22, 9), at(22, 10), A), stop("site", at(22, 11, 50), at(22, 12, 20), B)]);
  const base = await run({ now: at(21, 6), stopsByDay: stops });
  assert.equal(iso(base.slots[0].start), iso(at(22, 10, 30)));
  assert.equal(base.slots[0].detourMin, 15); assert.equal(base.slots[0].source, "estime");

  let recu = null;
  const refine = async (pairs) => { recu = pairs; return { travel: double, source: "google" }; };
  const r = await run({ now: at(21, 6), stopsByDay: stops, refine });
  assert.ok(Array.isArray(recu) && recu.length > 0 && recu.every((p) => p.length === 2));
  assert.ok(r.slots.length > 0);
  assert.ok(r.slots.every((s) => s.source === "google"));
  const s = r.slots[0];
  assert.equal(s.dayKey, "2026-12-22"); assert.equal(s.half, "pm");
  assert.equal(iso(s.start), iso(at(22, 13, 30))); assert.equal(s.detourMin, 30);
  assert.ok(!r.slots.some((x) => halfKey(x) === "2026-12-22/am"));
});

test("refine en échec : on garde les temps estimés, sans erreur", async () => {
  const r = await run({ now: at(21, 6), refine: async () => { throw new Error("quota"); } });
  assert.ok(r.slots.length > 0);
  assert.ok(r.slots.every((s) => s.source === "estime"));
});

test("au plus 3 créneaux, jamais deux dans la même demi-journée ; count respecté", async () => {
  for (const format of ["site", "visio"]) {
    const r = await run({ now: at(21, 6), place: format === "visio" ? agence : X, request: { format, urgence: "non_urgent" } });
    assert.equal(r.slots.length, 3);
    assert.equal(new Set(r.slots.map(halfKey)).size, 3);
  }
  const r2 = await run({ now: at(21, 6), count: 2 });
  assert.equal(r2.slots.length, 2);
});

test("au plus tôt dans 2 h, arrondi au quart d'heure suivant", async () => {
  const r = await run({ now: at(22, 9, 7), place: agence, request: { format: "visio" } });
  assert.equal(iso(r.slots[0].start), iso(at(22, 11, 15)));
});

/* ---- corrections de revue ---- */

test("I1 : block 08:30–11:00 → départ vers x après la fin du blocage (11:30), jamais pendant", async () => {
  const blk = stop("block", at(22, 8, 30), at(22, 11), null);
  const r = await run({ now: at(21, 6), stopsByDay: byDay([blk]) });
  assert.equal(iso(r.slots[0].start), iso(at(22, 11, 30)));
  for (const s of r.slots.filter((x) => x.dayKey === "2026-12-22")) assert.ok(s.start.getTime() - 20 * 60000 >= blk.end.getTime());
});

test("I1 : block 10:00–12:30 → pas de 09:00–10:00 dont le retour traverserait le blocage", async () => {
  const r = await run({ now: at(22, 6), stopsByDay: byDay([stop("block", at(22, 10), at(22, 12, 30), null)]) });
  assert.ok(r.slots.length > 0);
  assert.ok(!r.slots.some((s) => halfKey(s) === "2026-12-22/am"));
});

test("I2 : refine qui repousse un créneau après la limite → écarté, lundi matin valide en tête", async () => {
  const lent = async (a, b) => (meme(a, b) ? 0 : 40);
  const r = await run({ now: at(20, 10), request: { urgence: "critique" }, refine: async () => ({ travel: lent, source: "google" }) });
  assert.equal(r.horsDelai, false); assert.equal(r.message, null);
  assert.ok(r.slots.length > 0);
  assert.ok(r.slots.every((s) => s.horsDelai === false));
  assert.equal(r.slots[0].dayKey, "2026-12-21"); assert.equal(iso(r.slots[0].start), iso(at(21, 9, 15)));
});

test("I3 : les 5 premiers candidats invalidés par refine → lot suivant, créneaux dans le délai, pas de message", async () => {
  const stops = [];
  for (const d of [22, 23, 24, 25, 29]) stops.push(stop("site", at(d, 9), at(d, 10), A), stop("site", at(d, 11, 50), at(d, 12, 20), B));
  let appels = 0;
  const refine = async () => { appels++; return { travel: double, source: "google" }; };
  const r = await run({ now: at(21, 6), stopsByDay: byDay(stops), refine });
  assert.ok(appels >= 2);
  assert.equal(r.message, null); assert.equal(r.horsDelai, false);
  assert.equal(r.slots.length, 3);
  assert.ok(r.slots.every((s) => s.half === "pm" && s.source === "google" && !s.horsDelai));
});

test("I4 : AG après un rdv 17:00–18:00 ailleurs → début repoussé à 18:30 (trajet + marge)", async () => {
  const r = await run({ now: at(24, 8), request: { format: "ag", duree: 180 }, stopsByDay: byDay([stop("site", at(24, 17), at(24, 18), A)]) });
  const s = r.slots[0];
  assert.equal(s.dayKey, "2026-12-24");
  assert.equal(iso(s.start), iso(at(24, 18, 30))); assert.equal(iso(s.end), iso(at(24, 21, 30)));
});

test("m5 : source par créneau — « estime » si un de ses trajets n'a pas pu être servi", async () => {
  const stops = byDay([stop("site", at(22, 9), at(22, 10), A), stop("site", at(22, 11, 50), at(22, 12, 20), B)]);
  const partiel = async (a, b) => { if (meme(a, B) || meme(b, B)) throw new Error("trajet absent"); return double(a, b); };
  const r = await run({ now: at(21, 6), stopsByDay: stops, refine: async () => ({ travel: partiel, source: "google" }) });
  const pm = r.slots.find((s) => halfKey(s) === "2026-12-22/pm");
  assert.ok(pm); assert.equal(pm.source, "estime");
  assert.ok(r.slots.some((s) => s.source === "google"));
});

test("m6 : un rdv sur site sans adresse lisible (block, couleur 9) compte dans les 3 de la demi-journée", async () => {
  const blk = Object.assign(stop("block", at(22, 10, 30), at(22, 11), null), { colorId: "9" });
  const stops = byDay([stop("site", at(22, 8, 30), at(22, 9), A), stop("site", at(22, 9, 30), at(22, 10), B), blk]);
  const r = await run({ now: at(21, 6), stopsByDay: stops });
  assert.ok(r.slots.length > 0);
  assert.ok(!r.slots.some((s) => halfKey(s) === "2026-12-22/am"));
});

test("règles fournies : marge de 10 min, horaires du matin 09:30, délai urgent de 11 jours", async () => {
  const now = at(21, 6);
  // trajet 25 : défaut 08:30 + 25 + 5 = 09:00 ; marge 10 : 08:30 + 35 = 09:05 → 09:15
  const t25 = async (a, b) => (meme(a, b) ? 0 : 25);
  const def = await run({ now, travel: t25 });
  const m10 = await run({ now, travel: t25, rules: { ...rules, bike: { ...rules.bike, marginMin: 10 } } });
  assert.equal(iso(def.slots[0].start), iso(at(22, 9, 0)));
  assert.equal(iso(m10.slots[0].start), iso(at(22, 9, 15)));
  const am = await run({ now, rules: { ...rules, am: { start: "09:30", end: "12:30" } } });
  assert.equal(iso(am.slots[0].start), iso(at(22, 10, 0)));
  // urgent : jours bloqués jusqu'au 30 ; sous 7 jours rien (hors délai), sous 11 jours le 31
  const full = [];
  for (const d of [22, 23, 24, 25, 28, 29, 30]) full.push(allday(`2026-12-${d}`, `2026-12-${d + 1}`));
  const u7 = await run({ now, request: { urgence: "urgent" }, stopsByDay: byDay(full) });
  assert.equal(u7.horsDelai, true);
  const u10 = await run({ now, request: { urgence: "urgent" }, stopsByDay: byDay(full), rules: { ...rules, delays: { ...rules.delays, urgent: { days: 11 } } } });
  assert.equal(u10.horsDelai, false);
  assert.equal(u10.slots[0].dayKey, "2026-12-31");
});
