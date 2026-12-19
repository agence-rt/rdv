"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../src/config");
const { GeoError } = require("../src/geo");
const { Calendar, summaryFor, descriptionFor } = require("../src/calendar");
const { createFakeGoogle } = require("./fake-google");

const agence = { label: "47 avenue Mathurin Moreau 75019 Paris", lat: 48.8786, lon: 2.3772, score: 1 };
const BASE = "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(config.calendarId) + "/events";
const mk = (auth) => new Calendar({ auth, calendarId: config.calendarId, agence });

/* géocodeur factice : seules les requêtes connues aboutissent */
const geoFake = (table) => ({
  locate: async (adr) => {
    if (table[adr]) return table[adr];
    throw new GeoError("not_found", "Adresse non reconnue : corrigez-la");
  }
});
const lieu = (label, lat, lon) => ({ label, lat, lon, score: 0.9 });

test("toStops : journée entière → allday, visio → agence, rose sans lieu → site (arrondissement), bleu illisible → block", async () => {
  const events = [
    { id: "e1", summary: "Congés", start: { date: "2026-12-24" }, end: { date: "2026-12-25" } },
    { id: "e2", summary: "Visio STOUEN7", colorId: "3", start: { dateTime: "2026-12-22T09:00:00+01:00" }, end: { dateTime: "2026-12-22T10:00:00+01:00" } },
    { id: "e3", summary: "STOUEN7 — visite (17)", colorId: "4", start: { dateTime: "2026-12-22T10:30:00+01:00" }, end: { dateTime: "2026-12-22T11:30:00+01:00" } },
    { id: "e4", summary: "Rdv divers", colorId: "9", start: { dateTime: "2026-12-22T14:00:00+01:00" }, end: { dateTime: "2026-12-22T15:00:00+01:00" } }
  ];
  const p17 = lieu("75017 Paris", 48.887, 2.31);
  const stops = await mk(createFakeGoogle()).toStops(events, geoFake({ "75017 Paris": p17 }));
  assert.deepEqual(stops.map((s) => s.kind), ["allday", "visio", "site", "block"]);
  assert.equal(stops[0].place, null);
  assert.deepEqual(stops[1].place, agence);
  assert.deepEqual(stops[2].place, p17);
  assert.equal(stops[3].place, null);
  assert.equal(stops[2].id, "e3"); assert.equal(stops[2].colorId, "4"); assert.equal(stops[2].title, "STOUEN7 — visite (17)");
  assert.ok(stops[2].start instanceof Date && stops[2].end instanceof Date);
  assert.equal(stops[2].start.toISOString(), "2026-12-22T09:30:00.000Z");
});

test("toStops : le lieu (location) prime ; colorId vide = site ; adresse dans le titre ; échec réseau → block", async () => {
  const ev = (id, summary, extra) => Object.assign({ id, summary, start: { dateTime: "2026-12-22T10:00:00+01:00" }, end: { dateTime: "2026-12-22T11:00:00+01:00" } }, extra);
  const pLoc = lieu("12 rue de Rivoli 75004 Paris", 48.855, 2.36);
  const pTitre = lieu("5 rue Lacaze 75014 Paris", 48.83, 2.33);
  const geo = geoFake({ "12 rue de Rivoli 75004 Paris": pLoc, "5 rue Lacaze 75014 Paris": pTitre });
  const stops = await mk(createFakeGoogle()).toStops([
    ev("a", "STOUEN7 (17)", { location: "12 rue de Rivoli 75004 Paris" }),
    ev("b", "LACAZE5 — 5 rue Lacaze 75014 Paris"),
    ev("c", "Rdv ailleurs (8)", { location: "adresse inconnue" })
  ], geo);
  assert.deepEqual(stops.map((s) => s.kind), ["site", "site", "block"]);
  assert.deepEqual(stops[0].place, pLoc);
  assert.deepEqual(stops[1].place, pTitre);
  const reseau = await mk(createFakeGoogle()).toStops([ev("d", "X (3)", { location: "1 rue A" })], { locate: async () => { throw new GeoError("network", "hors ligne"); } });
  assert.equal(reseau[0].kind, "block");
});

test("toStops : AG (casse libre, pas AGOA), annulés et refusés ignorés", async () => {
  const ev = (id, summary, extra) => Object.assign({ id, summary, start: { dateTime: "2026-12-22T18:00:00+01:00" }, end: { dateTime: "2026-12-22T21:00:00+01:00" } }, extra);
  const pAg = lieu("Salle", 48.86, 2.34);
  const stops = await mk(createFakeGoogle()).toStops([
    ev("1", "AG STOUEN7", { location: "Salle" }),
    ev("2", "ag - Lacaze"),
    ev("3", "AGOA réunion", { colorId: "3" }),
    ev("4", "Annulé", { status: "cancelled" }),
    ev("5", "Refusé", { attendees: [{ self: true, responseStatus: "declined" }] }),
    ev("6", "Accepté", { colorId: "3", attendees: [{ self: true, responseStatus: "accepted" }] })
  ], geoFake({ Salle: pAg }));
  assert.deepEqual(stops.map((s) => [s.id, s.kind]), [["1", "ag"], ["2", "ag"], ["3", "visio"], ["6", "visio"]]);
  assert.deepEqual(stops[0].place, pAg);
  assert.equal(stops[1].place, null);
});

test("insert : POST avec colorId et dateTime à l'heure de Paris (hiver +01:00, été +02:00)", async () => {
  const auth = createFakeGoogle([{ method: "POST", url: BASE, reply: { id: "nouveau" } }]);
  const r = await mk(auth).insert({
    summary: "STOUEN7 — visite (17)", description: "d", location: "l", colorId: "9",
    start: new Date("2026-12-22T09:00:00Z"), end: new Date("2026-12-22T10:00:00Z")
  });
  assert.equal(r.id, "nouveau");
  const c = auth.calls[0];
  assert.equal(c.method, "POST"); assert.equal(c.url, BASE);
  assert.deepEqual(c.body, {
    summary: "STOUEN7 — visite (17)", description: "d", location: "l", colorId: "9",
    start: { dateTime: "2026-12-22T10:00:00+01:00", timeZone: "Europe/Paris" },
    end: { dateTime: "2026-12-22T11:00:00+01:00", timeZone: "Europe/Paris" }
  });
  await mk(auth).insert({ summary: "s", start: new Date("2026-07-01T08:00:00Z"), end: new Date("2026-07-01T09:00:00Z") });
  assert.equal(auth.calls[1].body.start.dateTime, "2026-07-01T10:00:00+02:00");
});

test("patch : PATCH sur l'événement, dates converties", async () => {
  const auth = createFakeGoogle([{ method: "PATCH", url: BASE + "/", reply: { id: "x" } }]);
  await mk(auth).patch("x", { colorId: "4", start: new Date("2026-12-22T09:00:00Z"), end: new Date("2026-12-22T10:00:00Z") });
  const c = auth.calls[0];
  assert.equal(c.url, BASE + "/x");
  assert.equal(c.body.colorId, "4");
  assert.equal(c.body.start.dateTime, "2026-12-22T10:00:00+01:00");
});

test("remove : 404 et 410 se résolvent, les autres erreurs remontent", async () => {
  const err = (status) => Object.assign(new Error("g"), { code: "google", status });
  for (const status of [404, 410]) {
    const auth = createFakeGoogle([{ method: "DELETE", url: BASE + "/", reply: err(status) }]);
    await mk(auth).remove("x");
    assert.equal(auth.calls[0].url, BASE + "/x");
  }
  const auth = createFakeGoogle([{ method: "DELETE", url: BASE + "/", reply: err(500) }]);
  await assert.rejects(() => mk(auth).remove("x"), (e) => e.status === 500);
});

test("list : paramètres attendus et pages enchaînées", async () => {
  const auth = createFakeGoogle([{
    method: "GET", url: BASE,
    reply: (c) => (/pageToken=p2/.test(c.url) ? { items: [{ id: "b" }] } : { items: [{ id: "a" }], nextPageToken: "p2" })
  }]);
  const items = await mk(auth).list(new Date("2026-12-21T00:00:00Z"), new Date("2026-12-28T00:00:00Z"));
  assert.deepEqual(items.map((i) => i.id), ["a", "b"]);
  const u = new URL(auth.calls[0].url);
  assert.equal(u.searchParams.get("singleEvents"), "true");
  assert.equal(u.searchParams.get("orderBy"), "startTime");
  assert.equal(u.searchParams.get("timeZone"), "Europe/Paris");
  assert.equal(u.searchParams.get("maxResults"), "250");
  assert.equal(u.searchParams.get("timeMin"), "2026-12-21T00:00:00.000Z");
  assert.equal(u.searchParams.get("timeMax"), "2026-12-28T00:00:00.000Z");
  assert.equal(new URL(auth.calls[1].url).searchParams.get("pageToken"), "p2");
});

test("summaryFor : code — objet (arr.)", () => {
  assert.equal(summaryFor({ code: "STOUEN7", objet: "visite", adresse: "7 avenue de Saint-Ouen 75017 Paris" }), "STOUEN7 — visite (17)");
  assert.equal(summaryFor({ code: "STOUEN7", adresse: "7 avenue de Saint-Ouen 75017 Paris" }), "STOUEN7 — visite (17)");
  assert.equal(summaryFor({ code: "X1", objet: "réunion", adresse: "3 rue A 75001 Paris" }), "X1 — réunion (01)");
  assert.equal(summaryFor({ code: "LANDY67", adresse: "67 rue du Landy 93200 Saint-Denis" }), "LANDY67 — visite (93200)");
  assert.equal(summaryFor({ code: "Z", adresse: "quelque part" }), "Z — visite");
});

test("descriptionFor : lignes françaises, lignes vides omises", () => {
  const d = descriptionFor({
    adresse: "7 avenue de Saint-Ouen 75017 Paris", contacts: "Mme Hardy 06 00 00 00 00", codePorte: "1234A",
    gestionnaire: "Cabinet Michau", telGest: "01 02 03 04 05", emailGest: "g@michau.fr", lienMail: "https://mail.google.com/x"
  });
  assert.equal(d, [
    "Adresse : 7 avenue de Saint-Ouen 75017 Paris", "Contacts sur place : Mme Hardy 06 00 00 00 00", "Code porte : 1234A",
    "Gestionnaire : Cabinet Michau — 01 02 03 04 05 — g@michau.fr", "Lien du mail : https://mail.google.com/x"
  ].join("\n"));
  assert.equal(descriptionFor({ adresse: "A", gestionnaire: "G" }), "Adresse : A\nGestionnaire : G");
  assert.equal(descriptionFor({}), "");
});

test("insert : extendedProperties transmis ; get : événement, ou null si 404/410", async () => {
  const auth = createFakeGoogle([
    { method: "POST", url: BASE, reply: { id: "e1" } },
    { method: "GET", url: BASE + "/e1", reply: { id: "e1", extendedProperties: { private: { agoaRdv: "12" } } } },
    { method: "GET", url: BASE + "/gone", reply: Object.assign(new Error("gone"), { status: 410 }) },
    { method: "GET", url: BASE + "/err", reply: Object.assign(new Error("panne"), { status: 500 }) }
  ]);
  await mk(auth).insert({ summary: "s", start: new Date("2026-12-22T09:00:00Z"), end: new Date("2026-12-22T10:00:00Z"), extendedProperties: { private: { agoaRdv: "12" } } });
  assert.deepEqual(auth.calls[0].body.extendedProperties, { private: { agoaRdv: "12" } });
  assert.equal((await mk(auth).get("e1")).extendedProperties.private.agoaRdv, "12");
  assert.equal(await mk(auth).get("gone"), null);
  await assert.rejects(() => mk(auth).get("err"), (e) => e.status === 500);
});
