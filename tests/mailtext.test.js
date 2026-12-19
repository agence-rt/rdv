"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { proposalText, DEFAULT_TEMPLATE } = require("../src/mailtext");

const slot = (s, e) => ({ start: new Date(s), end: new Date(e) });
const slots = [slot("2026-12-22T10:00:00+01:00", "2026-12-22T11:00:00+01:00"), slot("2026-12-23T14:30:00+01:00", "2026-12-23T15:30:00+01:00")];
const r = { code: "STOUEN7", adresse: "7 avenue de Saint-Ouen 75018 Paris", format: "site" };

test("proposalText : objet, 2 lignes de créneau « – », politesse, signature", () => {
  const { subject, body } = proposalText(r, slots);
  assert.equal(subject, "Rendez-vous — STOUEN7 — 7 avenue de Saint-Ouen 75018 Paris");
  const lignes = body.split("\n").filter((l) => l.startsWith("– "));
  assert.deepEqual(lignes, ["– mardi 22 décembre, 10 h 00 – 11 h 00", "– mercredi 23 décembre, 14 h 30 – 15 h 30"]);
  assert.ok(body.startsWith("Bonjour,"));
  assert.match(body, /une visite sur place pour l'immeuble situé au 7 avenue de Saint-Ouen 75018 Paris, sur l'un/);
  assert.match(body, /Merci de nous indiquer le créneau qui vous convient\./);
  assert.match(body, /Bien cordialement,\nAgence Rémi Thollet Architecte$/);
});

test("proposalText : visio et AG", () => {
  assert.match(proposalText({ ...r, format: "visio" }, slots).body, /visioconférence/);
  assert.match(proposalText({ ...r, format: "ag" }, slots).body, /assemblée générale/);
});

test("proposalText : fuseau Europe/Paris (UTC → heure locale)", () => {
  const { body } = proposalText(r, [slot("2026-07-07T08:00:00Z", "2026-07-07T09:00:00Z")]);
  assert.match(body, /– mardi 7 juillet, 10 h 00 – 11 h 00/);
});

test("proposalText : modèle personnalisé avec marqueurs", () => {
  const { subject, body } = proposalText(r, slots, "Code {{code}} / {{format}} / {{adresse}}\n{{creneaux}}\nFin");
  assert.equal(body, "Code STOUEN7 / une visite sur place / 7 avenue de Saint-Ouen 75018 Paris\n– mardi 22 décembre, 10 h 00 – 11 h 00\n– mercredi 23 décembre, 14 h 30 – 15 h 30\nFin");
  assert.equal(subject, "Rendez-vous — STOUEN7 — 7 avenue de Saint-Ouen 75018 Paris");
  assert.match(DEFAULT_TEMPLATE, /\{\{creneaux\}\}/);
});
