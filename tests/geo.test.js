"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Geo, GeoError, normalize } = require("../src/geo");

const reponse = (score, coords = [2.3772, 48.8786]) => ({
  ok: true, status: 200,
  json: async () => ({ features: score === null ? [] : [{ geometry: { coordinates: coords }, properties: { label: "47 Avenue Mathurin Moreau 75019 Paris", score } }] })
});

test("locate : score 0,95 → lieu avec lat et lon, URL BAN encodée", async () => {
  const urls = [];
  const geo = new Geo({ fetchImpl: async (u) => { urls.push(u); return reponse(0.95); }, cache: new Map() });
  const p = await geo.locate("47 avenue Mathurin Moreau 75019 Paris");
  assert.equal(p.lat, 48.8786);
  assert.equal(p.lon, 2.3772);
  assert.equal(p.score, 0.95);
  assert.equal(p.label, "47 Avenue Mathurin Moreau 75019 Paris");
  assert.equal(urls[0], "https://api-adresse.data.gouv.fr/search/?q=" + encodeURIComponent("47 avenue Mathurin Moreau 75019 Paris") + "&limit=1");
});

test("locate : score 0,4 ou réponse vide → GeoError not_found", async () => {
  for (const score of [0.4, null]) {
    const geo = new Geo({ fetchImpl: async () => reponse(score), cache: new Map() });
    await assert.rejects(() => geo.locate("12 rue inconnue"), (e) => e instanceof GeoError && e.code === "not_found" && e.message === "Adresse non reconnue : corrigez-la");
  }
});

test("locate : réseau coupé ou réponse non OK → GeoError network", async () => {
  const g1 = new Geo({ fetchImpl: async () => { throw new Error("réseau"); }, cache: new Map() });
  await assert.rejects(() => g1.locate("x"), (e) => e instanceof GeoError && e.code === "network");
  const g2 = new Geo({ fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }), cache: new Map() });
  await assert.rejects(() => g2.locate("x"), (e) => e instanceof GeoError && e.code === "network");
});

test("locate : cache par adresse normalisée (pas de second appel), échecs non mis en cache", async () => {
  let n = 0;
  const cache = new Map();
  const geo = new Geo({ fetchImpl: async () => { n++; return reponse(0.9); }, cache });
  await geo.locate("47 Avenue  Mathurin Moreau 75019 Paris ");
  await geo.locate("47 avenue mathurin moreau 75019 paris");
  assert.equal(n, 1);
  assert.equal(normalize("  47 Avenue   Moreau "), "47 avenue moreau");
  assert.equal(cache.size, 1);
  let m = 0;
  const g2 = new Geo({ fetchImpl: async () => { m++; return reponse(0.2); }, cache: new Map() });
  await assert.rejects(() => g2.locate("zzz"));
  await assert.rejects(() => g2.locate("zzz"));
  assert.equal(m, 2);
});
