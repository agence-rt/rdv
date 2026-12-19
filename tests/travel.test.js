"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../src/config");
const { Travel, estimateMin, decodePolyline, MARGE_MIN } = require("../src/travel");

const agence = { label: "agence", lat: 48.8786, lon: 2.3772, score: 1 };
const bastille = { label: "Bastille", lat: 48.8532, lon: 2.3692, score: 1 };
const nation = { label: "Nation", lat: 48.8483, lon: 2.3959, score: 1 };
const JOUR = 86400000;
const T0 = new Date("2026-12-19T10:00:00Z");

const matriceOk = (elements) => ({ ok: true, status: 200, json: async () => elements });

test("MARGE_MIN vient de la config (5)", () => {
  assert.equal(MARGE_MIN, config.rules.bike.marginMin);
  assert.equal(MARGE_MIN, 5);
});

test("estimateMin : agence → Bastille entre 13 et 18 min, symétrique, 0 pour le même lieu", () => {
  const m = estimateMin(agence, bastille);
  assert.ok(m >= 13 && m <= 18, "obtenu " + m);
  assert.equal(estimateMin(bastille, agence), m);
  assert.equal(estimateMin(agence, { ...agence }), 0);
});

test("matrix : Google « 754s » → 13 min, en-têtes et corps attendus", async () => {
  const appels = [];
  const fetchImpl = async (url, opt) => { appels.push({ url, opt }); return matriceOk([{ duration: "754s", condition: "ROUTE_EXISTS" }]); };
  const t = new Travel({ apiKey: "K", fetchImpl, cache: new Map(), now: () => T0 });
  const r = await t.matrix([agence], [bastille]);
  assert.deepEqual(r.min, [[13]]);
  assert.equal(r.source, "google");
  assert.equal(appels.length, 1);
  assert.equal(appels[0].url, "https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix");
  assert.equal(appels[0].opt.method, "POST");
  assert.equal(appels[0].opt.headers["X-Goog-Api-Key"], "K");
  assert.equal(appels[0].opt.headers["X-Goog-FieldMask"], "originIndex,destinationIndex,duration,condition");
  assert.equal(appels[0].opt.headers["Content-Type"], "application/json");
  const body = JSON.parse(appels[0].opt.body);
  assert.equal(body.travelMode, "BICYCLE");
  assert.deepEqual(body.origins[0], { waypoint: { location: { latLng: { latitude: agence.lat, longitude: agence.lon } } } });
  assert.deepEqual(body.destinations[0], { waypoint: { location: { latLng: { latitude: bastille.lat, longitude: bastille.lon } } } });
});

test("matrix : cache (pas de second appel), expiré après 91 jours", async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return matriceOk([{ duration: "754s", condition: "ROUTE_EXISTS" }]); };
  let maintenant = T0;
  const t = new Travel({ apiKey: "K", fetchImpl, cache: new Map(), now: () => maintenant });
  await t.matrix([agence], [bastille]);
  const r2 = await t.matrix([agence], [bastille]);
  assert.equal(n, 1);
  assert.deepEqual(r2, { min: [[13]], source: "google" });
  maintenant = new Date(T0.getTime() + 91 * JOUR);
  await t.matrix([agence], [bastille]);
  assert.equal(n, 2);
});

test("matrix : même lieu → 0 sans appel ; indices omis = 0 ; ne demande que les paires absentes", async () => {
  const corps = [];
  const fetchImpl = async (url, opt) => { corps.push(JSON.parse(opt.body)); return matriceOk([{ duration: "600s", condition: "ROUTE_EXISTS" }]); };
  const t = new Travel({ apiKey: "K", fetchImpl, cache: new Map(), now: () => T0 });
  const r = await t.matrix([agence], [{ ...agence }]);
  assert.deepEqual(r, { min: [[0]], source: "google" });
  assert.equal(corps.length, 0);
  const r2 = await t.matrix([agence, bastille], [bastille, nation]);
  // agence→bastille, agence→nation, bastille→nation demandées ; bastille→bastille = 0
  assert.equal(r2.min[1][0], 0);
  assert.equal(corps.length, 1);
});

test("matrix : élément sans ROUTE_EXISTS → estimation pour la paire, source estime", async () => {
  const fetchImpl = async () => matriceOk([{ originIndex: 0, destinationIndex: 0, condition: "ROUTE_NOT_FOUND" }]);
  const t = new Travel({ apiKey: "K", fetchImpl, cache: new Map(), now: () => T0 });
  const r = await t.matrix([agence], [bastille]);
  assert.equal(r.min[0][0], estimateMin(agence, bastille));
  assert.equal(r.source, "estime");
});

test("matrix : clé absente, 429 ou réseau coupé → estimation, source estime", async () => {
  const attendu = [[estimateMin(agence, bastille), estimateMin(agence, nation)]];
  const cas = [
    new Travel({ apiKey: "", fetchImpl: async () => { throw new Error("ne doit pas être appelé"); }, cache: new Map(), now: () => T0 }),
    new Travel({ apiKey: "K", fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }), cache: new Map(), now: () => T0 }),
    new Travel({ apiKey: "K", fetchImpl: async () => { throw new Error("réseau"); }, cache: new Map(), now: () => T0 })
  ];
  for (const t of cas) {
    const r = await t.matrix([agence], [bastille, nation]);
    assert.equal(r.source, "estime");
    assert.deepEqual(r.min, attendu);
  }
});

test("matrix : découpe en blocs de 25 × 25 au plus", async () => {
  const lieux = Array.from({ length: 30 }, (_, i) => ({ label: "p" + i, lat: 48.8 + i * 0.001, lon: 2.3 + i * 0.001, score: 1 }));
  const tailles = [];
  const fetchImpl = async (url, opt) => {
    const b = JSON.parse(opt.body);
    tailles.push([b.origins.length, b.destinations.length]);
    const el = [];
    for (let o = 0; o < b.origins.length; o++) for (let d = 0; d < b.destinations.length; d++) el.push({ originIndex: o, destinationIndex: d, duration: "300s", condition: "ROUTE_EXISTS" });
    return matriceOk(el);
  };
  const t = new Travel({ apiKey: "K", fetchImpl, cache: new Map(), now: () => T0 });
  const r = await t.matrix(lieux, [lieux[0], lieux[1]]);
  assert.ok(tailles.length >= 2);
  assert.ok(tailles.every(([o, d]) => o <= 25 && d <= 25));
  assert.equal(r.min.length, 30);
  assert.equal(r.min[5][1], 5);
  assert.equal(r.source, "google");
});

test("fn : cache, appel Google d'une paire, repli sans jamais lever", async () => {
  let n = 0;
  const t = new Travel({ apiKey: "K", fetchImpl: async () => { n++; return matriceOk([{ duration: "754s", condition: "ROUTE_EXISTS" }]); }, cache: new Map(), now: () => T0 });
  const f = t.fn();
  assert.equal(await f(agence, bastille), 13);
  assert.equal(await f(agence, bastille), 13);
  assert.equal(n, 1);
  const sansCle = new Travel({ apiKey: "", fetchImpl: async () => { throw new Error("non"); }, cache: new Map(), now: () => T0 }).fn();
  assert.equal(await sansCle(agence, bastille), estimateMin(agence, bastille));
  const casse = new Travel({ apiKey: "K", fetchImpl: async () => { throw new Error("réseau"); }, cache: new Map(), now: () => T0 }).fn();
  assert.equal(await casse(agence, bastille), estimateMin(agence, bastille));
});

test("decodePolyline : vecteur Google connu", () => {
  assert.deepEqual(decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@"), [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
});

test("route : Google → tracé décodé ; en-têtes et corps attendus", async () => {
  const appels = [];
  const fetchImpl = async (url, opt) => { appels.push({ url, opt }); return { ok: true, status: 200, json: async () => ({ routes: [{ duration: "900s", polyline: { encodedPolyline: "_p~iF~ps|U_ulLnnqC_mqNvxq`@" } }] }) }; };
  const t = new Travel({ apiKey: "K", fetchImpl, cache: new Map(), now: () => T0 });
  const r = await t.route([agence, bastille, nation, agence]);
  assert.equal(r.source, "google");
  assert.equal(r.polyline.length, 3);
  assert.equal(appels[0].url, "https://routes.googleapis.com/directions/v2:computeRoutes");
  assert.equal(appels[0].opt.headers["X-Goog-FieldMask"], "routes.polyline.encodedPolyline,routes.duration");
  const b = JSON.parse(appels[0].opt.body);
  assert.equal(b.travelMode, "BICYCLE");
  assert.equal(b.origin.location.latLng.latitude, agence.lat);
  assert.equal(b.intermediates.length, 2);
  assert.equal(b.destination.location.latLng.latitude, agence.lat);
});

test("route : sans clé / erreur → lignes droites, source estime", async () => {
  const pts = [agence, bastille, agence];
  const attendu = [[agence.lat, agence.lon], [bastille.lat, bastille.lon], [agence.lat, agence.lon]];
  const t1 = new Travel({ apiKey: "", fetchImpl: async () => { throw new Error("non"); }, cache: new Map(), now: () => T0 });
  assert.deepEqual(await t1.route(pts), { polyline: attendu, source: "estime" });
  const t2 = new Travel({ apiKey: "K", fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }), cache: new Map(), now: () => T0 });
  assert.deepEqual(await t2.route(pts), { polyline: attendu, source: "estime" });
  assert.deepEqual((await t1.route([agence])).polyline, [[agence.lat, agence.lon]]);
});
