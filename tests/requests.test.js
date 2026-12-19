"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../src/config");
const { RagicClient } = require("../src/ragic");
const { makeFake } = require("./fake-ragic");
const { Requests } = require("../src/requests");

async function setup(opts) {
  const fake = await makeFake(opts);
  const ragic = new RagicClient({ host: fake.host, apname: "agoa", apiKey: "KEY", protocol: "http" });
  return { fake, ragic, reqs: new Requests({ ragic, config }) };
}
const I = config.ragic.immeubles.ids;
const slot = (h) => ({ start: new Date(Date.UTC(2026, 11, 22, h)), end: new Date(Date.UTC(2026, 11, 22, h + 1)), dayKey: "2026-12-22", half: "am", insertAt: 0, detourMin: 12, nbDansDemiJournee: 1, horsDelai: false, source: "estime" });
const base = () => ({
  code: "STOUEN7", adresse: "7 avenue de Saint-Ouen 75018 Paris", format: "site", urgence: "urgent", duree: 60,
  dateDemande: new Date("2026-12-19T09:00:00.000Z"), dateLimite: new Date("2026-12-26T09:00:00.000Z"), objet: "visite fissures", origine: "mail", lienMail: "https://mail.google.com/x", threadId: "18c0ffee",
  contacts: "Mme Hardy 0600000000", gestionnaire: "M. Durand", emailGest: "d@syndic.fr", telGest: "0100000000", codePorte: "A1234",
  statut: "a_planifier", creneaux: [], retenu: null, events: {}, draftId: "", nbMessagesAuBrouillon: 0, saisiPar: "dieu@remithollet.fr", notes: "Note libre\nligne 2"
});

test("immeuble : trouve la fiche sans tenir compte de la casse ni des espaces", async () => {
  const { fake, reqs } = await setup();
  try {
    fake.sheets[config.ragic.immeubles.path].recs.set(1, {
      [I.code]: " STOUEN7 ", [I.adresse]: "7 avenue de Saint-Ouen", [I.codePostal]: "75018", [I.syndic]: "Foncia", [I.gestionnaire]: "M. Durand",
      [I.telGest]: "0100000000", [I.emailGest]: "d@foncia.fr", [I.assistante]: "Mme Roy", [I.telAssist]: "0100000001", [I.emailAssist]: "r@foncia.fr",
      [I.codePorte]: "A1234", [I.contactLoge]: "loge", [I.contactCS]: "cs"
    });
    fake.sheets[config.ragic.immeubles.path].recs.set(2, { [I.code]: "STOUEN70", [I.adresse]: "autre" });
    const r = await reqs.immeuble("  stouen7 ");
    assert.deepEqual(r, {
      code: "STOUEN7", adresse: "7 avenue de Saint-Ouen 75018", syndic: "Foncia", gestionnaire: "M. Durand", emailGest: "d@foncia.fr", telGest: "0100000000",
      assistante: "Mme Roy", emailAssist: "r@foncia.fr", telAssist: "0100000001", codePorte: "A1234", contactLoge: "loge", contactCS: "cs"
    });
  } finally { await fake.close(); }
});

test("immeuble : code inconnu ou vide → null", async () => {
  const { fake, reqs } = await setup();
  try {
    assert.equal(await reqs.immeuble("NOPE1"), null);
    assert.equal(await reqs.immeuble("  "), null);
  } finally { await fake.close(); }
});

test("save puis list : créneaux restitués en Slot avec des Date", async () => {
  const { fake, reqs } = await setup();
  try {
    const r = { ...base(), creneaux: [slot(8), slot(9)], retenu: slot(8), events: { [slot(8).start.toISOString()]: "ev1" }, nbMessagesAuBrouillon: 2, draftId: "dr1" };
    const saved = await reqs.save(r);
    assert.ok(saved.id);
    const [back] = await reqs.list();
    assert.equal(back.id, saved.id);
    assert.ok(back.creneaux[0].start instanceof Date && back.creneaux[0].end instanceof Date);
    assert.equal(back.creneaux[1].start.toISOString(), slot(9).start.toISOString());
    assert.equal(back.creneaux[0].detourMin, 12);
    assert.ok(back.retenu.start instanceof Date);
    assert.ok(back.dateDemande instanceof Date);
    assert.deepEqual({ ...back, id: undefined }, { ...r, id: undefined });
  } finally { await fake.close(); }
});

test("save : modifie la fiche existante, retenu vide → null", async () => {
  const { fake, reqs } = await setup();
  try {
    const saved = await reqs.save({ ...base(), creneaux: [slot(8)] });
    await reqs.save({ ...saved, statut: "proposes", retenu: null });
    const all = await reqs.list();
    assert.equal(all.length, 1);
    assert.equal(all[0].statut, "proposes");
    assert.equal(all[0].retenu, null);
    assert.equal(fake.sheets[config.ragic.rdv.path].recs.size, 1);
  } finally { await fake.close(); }
});

test("checkSchema : libellé manquant signalé, feuille complète → []", async () => {
  const a = await setup({ skipLabels: ["Thread ID"] });
  const b = await setup();
  try {
    assert.deepEqual(await a.reqs.checkSchema(), ["Thread ID"]);
    assert.deepEqual(await b.reqs.checkSchema(), []);
  } finally { await a.fake.close(); await b.fake.close(); }
});

test("libellés lisibles : save écrit « En cours de validation », list relit en_validation (et accepte codes/libellés approximatifs)", async () => {
  const { fake, reqs } = await setup();
  try {
    const saved = await reqs.save({ ...base(), statut: "en_validation", format: "visio", urgence: "non_urgent", origine: "tel" });
    const rec = [...fake.sheets[config.ragic.rdv.path].recs.values()][0];
    const id = (l) => fake.fieldId(config.ragic.rdv.path, l);
    assert.equal(rec[id("Statut")], "En cours de validation");
    assert.equal(rec[id("Format")], "Visio");
    assert.equal(rec[id("Urgence")], "Non urgent");
    assert.equal(rec[id("Origine")], "Téléphone");
    const [back] = await reqs.list();
    assert.equal(back.statut, "en_validation"); assert.equal(back.format, "visio"); assert.equal(back.urgence, "non_urgent"); assert.equal(back.origine, "tel");
    rec[id("Statut")] = "  confirmé "; rec[id("Urgence")] = "critique"; rec[id("Format")] = " SUR SITE";
    const [b2] = await reqs.list();
    assert.equal(b2.statut, "confirme"); assert.equal(b2.urgence, "critique"); assert.equal(b2.format, "site");
    assert.equal(saved.id, b2.id);
  } finally { await fake.close(); }
});

test("Date limite vide → null ; « Objet » facultatif : absent de la feuille, ni signalé ni écrit", async () => {
  const { fake, reqs } = await setup({ skipLabels: ["Objet"] });
  try {
    assert.deepEqual(await reqs.checkSchema(), []);
    const saved = await reqs.save({ ...base(), dateLimite: null, objet: "visite" });
    const back = await reqs.get(saved.id);
    assert.equal(back.dateLimite, null);
    assert.equal(back.objet, "");
    assert.equal(back.code, "STOUEN7");
    assert.equal(await reqs.get(424242), null);
  } finally { await fake.close(); }
});
