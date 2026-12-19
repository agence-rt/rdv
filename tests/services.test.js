"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const config = require("../src/config");
const { RagicClient } = require("../src/ragic");
const { deadline } = require("../src/rules");
const { makeFake } = require("./fake-ragic");
const { createFakeGoogle } = require("./fake-google");
const { Services } = require("../src/services");

const CAL = "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(config.calendarId) + "/events";
const GM = "https://gmail.googleapis.com/gmail/v1/users/me";
const NOW = new Date("2026-12-21T08:00:00.000Z");   // lundi 21 décembre 2026, 09:00 à Paris
const THREAD = "18c0ffee00000001";

/* Géocodage BAN et Google Routes factices */
const LIEUX = {
  "47 avenue mathurin moreau": [2.3772, 48.8786],
  "7 avenue de saint-ouen": [2.3270, 48.8880],
  "12 rue de constantinople": [2.3200, 48.8810]
};
function fakeFetch() {
  const calls = [];
  const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
  const fn = async (url, opts = {}) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.startsWith("https://api-adresse.data.gouv.fr/search/")) {
      const q = new URL(url).searchParams.get("q").toLowerCase();
      const k = Object.keys(LIEUX).find((x) => q.includes(x));
      if (!k) return json({ features: [] });
      return json({ features: [{ geometry: { coordinates: LIEUX[k] }, properties: { label: q, score: 0.95 } }] });
    }
    if (url.includes("computeRouteMatrix")) {
      const b = JSON.parse(opts.body), out = [];
      b.origins.forEach((_o, i) => b.destinations.forEach((_d, j) => out.push({ originIndex: i, destinationIndex: j, duration: "600s", condition: "ROUTE_EXISTS" })));
      return json(out);
    }
    if (url.includes("computeRoutes")) return json({ routes: [{ polyline: { encodedPolyline: "_p~iF~ps|U_ulLnnqC" } }] });
    throw new Error("fakeFetch : URL inattendue " + url);
  };
  fn.calls = calls;
  return fn;
}

const memVault = () => { const m = new Map(); return { get: (k) => (m.has(k) ? m.get(k) : null), set: (k, v) => m.set(k, String(v)), remove: (k) => m.delete(k) }; };

const hdr = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));
const gmsg = (id, t, from, extra = {}) => ({ id, internalDate: String(t), labelIds: extra.labels || ["INBOX"], payload: { headers: hdr({ From: from, Subject: extra.subject || "Demande de visite STOUEN7", "Message-ID": `<${id}@mail>` }) } });

/** Faux Agenda + Gmail : événements créés numérotés, fil modifiable. */
function fakeGoogle({ events = [], failInsertAt = 0, listCreated = false } = {}) {
  const thread = { id: THREAD, messages: [gmsg("m1", 1000, "Agence <agence@remithollet.fr>"), gmsg("m2", 2000, "M. Durand <durand@syndic.fr>")] };
  let n = 0, inserts = 0;
  const store = new Map(events.map((e) => [e.id, e]));   // événements de l'agenda (créés ou existants)
  const evId = (c) => decodeURIComponent(c.url.slice(CAL.length + 1));
  const auth = createFakeGoogle([
    { method: "GET", url: CAL + "?", reply: () => ({ items: listCreated ? [...store.values()] : events }) },
    { method: "GET", url: CAL + "/", reply: (c) => store.get(evId(c)) || Object.assign(new Error("Not Found"), { status: 404 }) },
    { method: "POST", url: CAL, reply: (c) => { inserts++; if (failInsertAt && inserts === failInsertAt) return Object.assign(new Error("Agenda indisponible"), { status: 500 }); const ev = { ...c.body, id: "ev" + (++n) }; store.set(ev.id, ev); return { id: ev.id }; } },
    { method: "PATCH", url: CAL + "/", reply: (c) => Object.assign(store.get(evId(c)) || {}, c.body) },
    { method: "DELETE", url: CAL + "/", reply: (c) => { store.delete(evId(c)); return null; } },
    { method: "DELETE", url: GM + "/drafts/", reply: null },
    { method: "GET", url: GM + "/threads/" + THREAD, reply: () => thread },
    { method: "POST", url: GM + "/drafts", reply: () => { thread.messages.push(gmsg("d1", 3000, "agence@remithollet.fr", { labels: ["DRAFT"] })); return { id: "dr1", message: { id: "md1" } }; } }
  ]);
  auth.signedIn = () => true;
  auth.user = () => ({ email: "dieu@remithollet.fr" });
  auth.thread = thread;
  auth.store = store;
  return auth;
}

async function setup({ google, mapsKey = "MAPS", settings } = {}) {
  const fake = await makeFake();
  const ragic = new RagicClient({ host: fake.host, apname: "agoa", apiKey: "KEY", protocol: "http" });
  const vault = memVault();
  if (mapsKey) vault.set("maps_key", mapsKey);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agoa-rdv-"));
  if (settings) fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify(settings));
  const auth = google || fakeGoogle();
  const fetchImpl = fakeFetch();
  const svc = new Services({ vault, auth, ragic, fetchImpl, now: () => NOW, dataDir, log: () => {} });
  const done = async () => { svc.stopReplyTimer(); await fake.close(); fs.rmSync(dataDir, { recursive: true, force: true }); };
  return { fake, svc, auth, fetchImpl, vault, dataDir, done };
}

const input = (o = {}) => Object.assign({
  code: "STOUEN7", adresse: "7 avenue de Saint-Ouen 75018 Paris", format: "site", urgence: "urgent", duree: 60, origine: "mail",
  lienMail: "https://mail.google.com/mail/u/0/#inbox/" + THREAD, threadId: THREAD, contacts: "Mme Hardy 0600000000",
  gestionnaire: "M. Durand", emailGest: "durand@syndic.fr", telGest: "0100000000", codePorte: "A1234", objet: "visite"
}, o);

const calls = (auth, method, prefix) => auth.calls.filter((c) => c.method === method && c.url.startsWith(prefix));
const key = (s) => new Date(s.start).toISOString();

test("scénario complet : demande par mail → 3 créneaux → brouillon dans le fil + 2 « à confirmer » → réponse → confirmé", async () => {
  const t = await setup();
  try {
    // 1. création
    const r = await t.svc.createRequest(input());
    assert.ok(r.id);
    assert.equal(r.statut, "a_planifier");
    assert.equal(r.threadId, THREAD);
    assert.equal(r.dateLimite.toISOString(), deadline("urgent", NOW).toISOString());
    assert.equal(r.saisiPar, "dieu@remithollet.fr");

    // 2. propositions
    const p = await t.svc.propose(r.id);
    assert.equal(p.slots.length, 3);
    assert.equal(p.horsDelai, false);
    assert.ok(p.slots.every((s) => s.source === "google"), "refine Google utilisé");
    assert.ok(t.fetchImpl.calls.some((c) => c.url.includes("computeRouteMatrix")));
    assert.ok(p.slots[0].place && typeof p.slots[0].place.lat === "number", "lieu du rdv porté par le créneau (carte)");
    const afterPropose = (await t.svc.list()).find((x) => x.id === r.id);
    assert.equal(afterPropose.statut, "proposes");
    assert.equal(afterPropose.creneaux.length, 3);
    assert.equal(calls(t.auth, "POST", CAL).length, 0, "propose n'écrit rien dans l'agenda");

    // 3. brouillon + 2 événements à confirmer
    const keys = [key(p.slots[0]), key(p.slots[1])];
    const m = await t.svc.prepareMail(r.id, keys);
    assert.match(m.draftLink, /#drafts\?compose=md1$/);
    const drafts = calls(t.auth, "POST", GM + "/drafts");
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].body.message.threadId, THREAD);
    const mime = Buffer.from(drafts[0].body.message.raw, "base64url").toString("utf8");
    assert.match(mime, /^To: durand@syndic\.fr/m, "réponse à l'expéditeur extérieur");
    assert.match(mime, /^In-Reply-To: <m2@mail>/m);
    assert.match(mime, /^Subject: Re: Demande de visite STOUEN7/m);
    const inserts = calls(t.auth, "POST", CAL);
    assert.equal(inserts.length, 2);
    assert.ok(inserts.every((c) => c.body.colorId === "9"));
    assert.equal(inserts[0].body.summary, "STOUEN7 — visite (18)");
    assert.equal(inserts[0].body.location, "7 avenue de Saint-Ouen 75018 Paris");
    const enVal = (await t.svc.list()).find((x) => x.id === r.id);
    assert.equal(enVal.statut, "en_validation");
    assert.deepEqual(enVal.events, { [keys[0]]: "ev1", [keys[1]]: "ev2" });
    assert.equal(enVal.draftId, "dr1");
    assert.equal(enVal.nbMessagesAuBrouillon, 2, "messages hors brouillon au moment du brouillon");

    // 4. pas encore de réponse, puis réponse extérieure
    assert.deepEqual(await t.svc.checkReplies(), []);
    t.auth.thread.messages.push(gmsg("m3", 4000, "M. Durand <durand@syndic.fr>"));
    assert.deepEqual(await t.svc.checkReplies(), [r.id]);

    // 5. confirmation
    await t.svc.confirm(r.id, keys[1]);
    const patches = calls(t.auth, "PATCH", CAL + "/");
    assert.equal(patches.length, 1);
    assert.ok(patches[0].url.endsWith("/ev2"));
    assert.equal(patches[0].body.colorId, "4");
    assert.match(patches[0].body.description, /Code porte : A1234/);
    const removes = calls(t.auth, "DELETE", CAL + "/");
    assert.equal(removes.length, 1);
    assert.ok(removes[0].url.endsWith("/ev1"));
    const fin = (await t.svc.list()).find((x) => x.id === r.id);
    assert.equal(fin.statut, "confirme");
    assert.equal(key(fin.retenu), keys[1]);
    assert.deepEqual(fin.events, { [keys[1]]: "ev2" });
  } finally { await t.done(); }
});

test("demande par téléphone : nouveau brouillon (sans threadId) adressé à emailGest", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input({ origine: "tel", threadId: "", lienMail: "", adresse: "12 rue de Constantinople 75008 Paris", code: "CONSTANTINOPLE12" }));
    assert.equal(r.origine, "tel");
    const p = await t.svc.propose(r.id);
    assert.ok(p.slots.length >= 1);
    assert.ok(p.slots.every((s) => s.source === "estime"), "sans clé Maps : temps estimés");
    await t.svc.prepareMail(r.id, [key(p.slots[0])]);
    const [d] = calls(t.auth, "POST", GM + "/drafts");
    assert.equal(d.body.message.threadId, undefined);
    const mime = Buffer.from(d.body.message.raw, "base64url").toString("utf8");
    assert.match(mime, /^To: durand@syndic\.fr/m);
    assert.doesNotMatch(mime, /In-Reply-To/);
    assert.equal(calls(t.auth, "GET", GM + "/threads").length, 0);
    const back = (await t.svc.list())[0];
    assert.equal(back.statut, "en_validation");
    assert.equal(back.nbMessagesAuBrouillon, 0);
  } finally { await t.done(); }
});

test("téléphone sans e-mail du gestionnaire : erreur, ni brouillon ni événement", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input({ origine: "tel", threadId: "", lienMail: "", emailGest: "" }));
    const p = await t.svc.propose(r.id);
    await assert.rejects(t.svc.prepareMail(r.id, [key(p.slots[0])]), /E-mail du gestionnaire manquant/);
    assert.equal(calls(t.auth, "POST", GM + "/drafts").length, 0);
    assert.equal(calls(t.auth, "POST", CAL).length, 0);
  } finally { await t.done(); }
});

test("cancel : supprime tous les événements créés, statut annule", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    await t.svc.prepareMail(r.id, p.slots.map(key));
    await t.svc.cancel(r.id);
    const removes = calls(t.auth, "DELETE", CAL + "/").map((c) => c.url.split("/").pop()).sort();
    assert.deepEqual(removes, ["ev1", "ev2", "ev3"]);
    const back = (await t.svc.list())[0];
    assert.equal(back.statut, "annule");
    assert.deepEqual(back.events, {});
  } finally { await t.done(); }
});

test("adresse non reconnue : propose échoue (not_found), rien écrit dans l'agenda ni dans Ragic", async () => {
  const t = await setup();
  try {
    const r = await t.svc.createRequest(input({ adresse: "99 rue Imaginaire 99999 Nulle-Part" }));
    const updates = () => t.fake.calls.filter((c) => c.startsWith("POST ") && /\/\d+\/\d+$/.test(c)).length;
    const before = updates();
    await assert.rejects(t.svc.propose(r.id), (e) => e.code === "not_found" && /Adresse non reconnue/.test(e.message));
    assert.equal(t.auth.calls.filter((c) => c.method !== "GET").length, 0);
    assert.equal(updates(), before);
    assert.equal((await t.svc.list())[0].statut, "a_planifier");
  } finally { await t.done(); }
});

test("prepareMail : échec d'un insert → événements déjà créés et brouillon supprimés, erreur relancée, statut inchangé", async () => {
  const t = await setup({ mapsKey: null, google: fakeGoogle({ failInsertAt: 2 }) });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    await assert.rejects(t.svc.prepareMail(r.id, p.slots.map(key)), /Agenda indisponible/);
    const removes = calls(t.auth, "DELETE", CAL + "/").map((c) => c.url.split("/").pop());
    assert.deepEqual(removes, ["ev1"]);
    const back = (await t.svc.list())[0];
    assert.equal(back.statut, "proposes");
    assert.deepEqual(back.events, {});
    assert.equal(back.draftId, "");
    assert.deepEqual(calls(t.auth, "DELETE", GM + "/drafts/").map((c) => c.url), [GM + "/drafts/dr1"]);
  } finally { await t.done(); }
});

test("prepareMail : créneau inconnu ou mail déjà préparé → refus sans écriture", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    await assert.rejects(t.svc.prepareMail(r.id, ["2027-01-01T00:00:00.000Z"]), /Créneau inconnu/);
    await assert.rejects(t.svc.prepareMail(r.id, []), /Choisissez au moins un créneau/);
    assert.equal(t.auth.calls.filter((c) => c.method !== "GET").length, 0);
    await t.svc.prepareMail(r.id, [key(p.slots[0])]);
    await assert.rejects(t.svc.prepareMail(r.id, [key(p.slots[1])]), /déjà été préparé/);
    assert.equal(calls(t.auth, "POST", CAL).length, 1);
  } finally { await t.done(); }
});

test("confirm : créneau absent des événements de la demande → refus, aucun appel à l'agenda", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    await t.svc.prepareMail(r.id, [key(p.slots[0])]);
    const n = t.auth.calls.length;
    await assert.rejects(t.svc.confirm(r.id, key(p.slots[2])), /Créneau inconnu/);
    assert.equal(t.auth.calls.length, n);
  } finally { await t.done(); }
});

test("checkReplies : une erreur sur une demande est journalisée et n'empêche pas les autres", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const a = await t.svc.createRequest(input());
    const B = "18c0ffee000000ff";
    t.auth.on("GET", GM + "/threads/" + B, { id: B, messages: [gmsg("b1", 1000, "autre@syndic.fr")] });
    const b = await t.svc.createRequest(input({ threadId: B, lienMail: "" }));
    for (const r of [a, b]) { const p = await t.svc.propose(r.id); await t.svc.prepareMail(r.id, [key(p.slots[0])]); }
    t.auth.thread.messages.push(gmsg("m3", 4000, "durand@syndic.fr"));
    t.auth.on("GET", GM + "/threads/" + B, new Error("réseau coupé"));   // le fil de b devient illisible
    assert.deepEqual(await t.svc.checkReplies(), [a.id]);
  } finally { await t.done(); }
});

test("réglages : une vitesse vélo enregistrée change l'estimation utilisée par propose", async () => {
  const lent = await setup({ mapsKey: null });
  const rapide = await setup({ mapsKey: null });
  try {
    await rapide.svc.saveSettings({ rules: { bike: { kmh: 30 } } });
    assert.equal((await rapide.svc.getSettings()).rules.bike.kmh, 30);
    assert.equal((await rapide.svc.getSettings()).rules.bike.coefficient, config.rules.bike.coefficient, "fusion sur les règles par défaut");
    const d = async (t) => { const r = await t.svc.createRequest(input()); return (await t.svc.propose(r.id)).slots[0].detourMin; };
    const dl = await d(lent), dr = await d(rapide);
    assert.ok(dl > 0);
    assert.ok(Math.abs(dr - dl / 2) <= 1, `détour à 30 km/h (${dr}) ≈ moitié de celui à 15 km/h (${dl})`);
  } finally { await lent.done(); await rapide.done(); }
});

test("réglages : modèle de mail enregistré utilisé pour le brouillon ; fichier settings.json", async () => {
  const t = await setup({ mapsKey: null });
  try {
    await t.svc.saveSettings({ mailTemplate: "Bonjour,\n{{creneaux}}\nMerci" });
    assert.ok(fs.existsSync(path.join(t.dataDir, "settings.json")));
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    await t.svc.prepareMail(r.id, [key(p.slots[0])]);
    const [d] = calls(t.auth, "POST", GM + "/drafts");
    const mime = Buffer.from(d.body.message.raw, "base64url").toString("utf8");
    const body = Buffer.from(mime.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8");
    assert.match(body, /^Bonjour,\r\n– .+\r\nMerci$/);
  } finally { await t.done(); }
});

test("dayView : tracé vert agence → tournée → agence, rouge p → x → n pour un créneau", async () => {
  const site = { id: "x1", summary: "VOLTAIRE46 — visite", colorId: "4", location: "12 rue de Constantinople 75008 Paris",
    start: { dateTime: "2026-12-22T10:00:00+01:00" }, end: { dateTime: "2026-12-22T11:00:00+01:00" } };
  const t = await setup({ mapsKey: null, google: fakeGoogle({ events: [site] }) });
  try {
    const v = await t.svc.dayView("2026-12-22");
    assert.equal(v.stops.length, 1);
    assert.equal(v.stops[0].kind, "site");
    const A = [48.8786, 2.3772], S = [48.8810, 2.3200], X = [48.8880, 2.3270];
    assert.deepEqual(v.polylineVerte, [A, S, A]);
    assert.equal(v.polylineRouge, null);
    const slot = { start: new Date("2026-12-22T11:30:00Z"), end: new Date("2026-12-22T12:30:00Z"), dayKey: "2026-12-22", insertAt: 2, place: { label: "x", lat: X[0], lon: X[1] } };
    const v2 = await t.svc.dayView("2026-12-22", slot);
    assert.deepEqual(v2.polylineRouge, [S, X, A]);
    const listCall = calls(t.auth, "GET", CAL + "?")[0];
    assert.match(listCall.url, /timeMin=2026-12-21T23%3A00%3A00\.000Z/);
  } finally { await t.done(); }
});

test("state et setMapsKey ; caches persistés dans le dossier de données", async () => {
  const t = await setup({ mapsKey: null });
  try {
    assert.deepEqual(await t.svc.state(), { google: true, ragic: true, mapsKey: false, champsManquants: [] });
    t.svc.setMapsKey("  CLE  ");
    assert.equal(t.vault.get("maps_key"), "CLE");
    assert.equal((await t.svc.state()).mapsKey, true);
    assert.throws(() => t.svc.setMapsKey("  "), /Clé Google Maps vide/);
    const r = await t.svc.createRequest(input());
    await t.svc.propose(r.id);
    const geo = JSON.parse(fs.readFileSync(path.join(t.dataDir, "geo-cache.json"), "utf8"));
    assert.ok(Object.keys(geo).some((k) => k.includes("saint-ouen")));
    assert.ok(fs.existsSync(path.join(t.dataDir, "travel-cache.json")));
  } finally { await t.done(); }
});

test("createRequest : identifiant de fil invalide refusé, urgence inconnue refusée", async () => {
  const t = await setup({ mapsKey: null });
  try {
    await assert.rejects(t.svc.createRequest(input({ threadId: "#inbox/FMfcgzQXJ" })), /Identifiant de fil Gmail invalide/);
    await assert.rejects(t.svc.createRequest(input({ urgence: "tres_urgent" })), /Urgence inconnue/);
    const r = await t.svc.createRequest(input({ urgence: "non_urgent" }));
    assert.equal(r.dateLimite, null);
  } finally { await t.done(); }
});

test("startReplyTimer : vérifie à l'ouverture puis toutes les 5 min, seulement si connecté à Google", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const seen = [];
    let tick = null, delay = 0;
    const timers = { setInterval: (f, ms) => { tick = f; delay = ms; return 1; }, clearInterval: () => { tick = null; } };
    t.svc.checkReplies = async () => ["42"];
    await t.svc.startReplyTimer((ids) => seen.push(ids), timers);
    assert.equal(delay, 5 * 60 * 1000);
    assert.deepEqual(seen, [["42"]]);
    t.auth.signedIn = () => false;
    await tick();
    assert.equal(seen.length, 1);
    t.svc.stopReplyTimer();
    assert.equal(tick, null);
  } finally { await t.done(); }
});

test("preload : mêmes méthodes que IPC_METHODS (canaux rdv:<méthode>)", () => {
  const { IPC_METHODS } = require("../src/services");
  const src = fs.readFileSync(path.join(__dirname, "..", "preload.js"), "utf8");
  const list = JSON.parse(src.match(/const METHODS = (\[[^\]]*\])/)[1].replace(/\s+/g, " "));
  assert.deepEqual(list, IPC_METHODS);
  for (const m of IPC_METHODS) assert.equal(typeof Services.prototype[m], "function", m);
});

/* ---------- corrections de revue ---------- */

test("verrou : deux prepareMail simultanés → un seul brouillon, un seul jeu d'événements, tous suivis", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    const ks = [key(p.slots[0]), key(p.slots[1])];
    const res = await Promise.allSettled([t.svc.prepareMail(r.id, ks), t.svc.prepareMail(r.id, ks)]);
    assert.equal(res.filter((x) => x.status === "fulfilled").length, 1);
    assert.match(res.find((x) => x.status === "rejected").reason.message, /Opération déjà en cours pour cette demande/);
    assert.equal(calls(t.auth, "POST", GM + "/drafts").length, 1);
    assert.equal(calls(t.auth, "POST", CAL).length, 2);
    const back = (await t.svc.list())[0];
    assert.deepEqual(Object.values(back.events).sort(), ["ev1", "ev2"]);
    assert.equal(back.statut, "en_validation");
    await t.svc.prepareMail(r.id, ks).catch(() => {});   // verrou relâché : refus « déjà préparé », pas « en cours »
    await assert.rejects(t.svc.prepareMail(r.id, ks), /déjà été préparé/);
  } finally { await t.done(); }
});

test("verrou : propose pendant prepareMail est refusé ; l'état enregistré reste en_validation", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    const [a, b] = await Promise.allSettled([t.svc.prepareMail(r.id, [key(p.slots[0])]), t.svc.propose(r.id)]);
    assert.equal(a.status, "fulfilled");
    assert.match(b.reason.message, /Opération déjà en cours/);
    const back = (await t.svc.list())[0];
    assert.equal(back.statut, "en_validation");
    assert.deepEqual(Object.values(back.events), ["ev1"]);
    // une autre demande n'est pas bloquée
    const r2 = await t.svc.createRequest(input());
    const [c, d] = await Promise.allSettled([t.svc.propose(r.id), t.svc.propose(r2.id)]);
    assert.match(c.reason.message, /déjà dans l'agenda/);
    assert.equal(d.status, "fulfilled");
  } finally { await t.done(); }
});

test("confirm après échec partiel : seul le créneau retenu est accepté, l'événement confirmé n'est jamais supprimé", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    const ks = p.slots.map(key);
    await t.svc.prepareMail(r.id, ks);                       // ev1, ev2, ev3
    let pannes = 1;
    t.auth.on("DELETE", CAL + "/ev1", () => (pannes-- > 0 ? Object.assign(new Error("panne"), { status: 500 }) : (t.auth.store.delete("ev1"), null)));
    await assert.rejects(t.svc.confirm(r.id, ks[2]), (e) => e.code === "partial");
    let back = (await t.svc.list())[0];
    assert.equal(back.statut, "confirme");
    assert.deepEqual(back.events, { [ks[2]]: "ev3", [ks[0]]: "ev1" });
    const n = t.auth.calls.filter((c) => c.method !== "GET").length;
    await assert.rejects(t.svc.confirm(r.id, ks[0]), /déjà confirmée sur un autre créneau/);
    assert.equal(t.auth.calls.filter((c) => c.method !== "GET").length, n, "aucune écriture");
    await t.svc.confirm(r.id, ks[2]);                        // nouvel essai : fin du nettoyage
    back = (await t.svc.list())[0];
    assert.deepEqual(back.events, { [ks[2]]: "ev3" });
    assert.ok(t.auth.store.has("ev3") && !t.auth.store.has("ev1"));
    assert.ok(!calls(t.auth, "DELETE", CAL + "/ev3").length);
  } finally { await t.done(); }
});

test("marque agoaRdv : un id d'événement étranger saisi dans Ragic n'est jamais modifié ni supprimé", async () => {
  const foreign = { id: "rdvRemi", summary: "Rdv de Rémi", start: { dateTime: "2026-12-22T10:00:00+01:00" }, end: { dateTime: "2026-12-22T11:00:00+01:00" } };
  const t = await setup({ mapsKey: null, google: fakeGoogle({ events: [foreign] }) });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    const ks = p.slots.slice(0, 2).map(key);
    await t.svc.prepareMail(r.id, ks);
    assert.ok(calls(t.auth, "POST", CAL).every((c) => c.body.extendedProperties.private.agoaRdv === r.id));
    const reqs = await t.svc._requests();
    const cur = await reqs.get(r.id);
    await reqs.save({ ...cur, events: { [ks[0]]: "rdvRemi", [ks[1]]: "ev2" } });   // champ « Événements Google » modifié à la main
    await assert.rejects(t.svc.confirm(r.id, ks[0]), (e) => e.code === "foreign");
    await assert.rejects(t.svc.cancel(r.id), (e) => e.code === "partial");
    assert.equal(calls(t.auth, "PATCH", CAL + "/rdvRemi").length, 0);
    assert.equal(calls(t.auth, "DELETE", CAL + "/rdvRemi").length, 0);
    assert.ok(t.auth.store.has("rdvRemi"));
    assert.ok(!t.auth.store.has("ev2"), "l'événement de la demande est bien supprimé");
    assert.deepEqual((await reqs.get(r.id)).events, { [ks[0]]: "rdvRemi" });
  } finally { await t.done(); }
});

test("prepareMail : échec de l'enregistrement Ragic → événements et brouillon supprimés", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    const reqs = await t.svc._requests(), orig = reqs.save.bind(reqs);
    reqs.save = async (x) => { if (x.statut === "en_validation") throw new Error("Ragic indisponible"); return orig(x); };
    await assert.rejects(t.svc.prepareMail(r.id, p.slots.slice(0, 2).map(key)), /Ragic indisponible/);
    assert.equal(t.auth.store.size, 0);
    assert.deepEqual(calls(t.auth, "DELETE", GM + "/drafts/").map((c) => c.url), [GM + "/drafts/dr1"]);
    reqs.save = orig;
    assert.equal((await t.svc.list())[0].statut, "proposes");
  } finally { await t.done(); }
});

test("réglages : marge, délai urgent et horaires du matin enregistrés sont appliqués", async () => {
  const first = async (settings) => {
    const t = await setup({ mapsKey: null });
    try {
      if (settings) await t.svc.saveSettings({ rules: settings });
      const r = await t.svc.createRequest(input());
      const p = await t.svc.propose(r.id);
      const timeMax = new URL(calls(t.auth, "GET", CAL + "?")[0].url).searchParams.get("timeMax");
      return { start: p.slots[0].start.toISOString(), dateLimite: r.dateLimite.toISOString(), timeMax };
    } finally { await t.done(); }
  };
  const def = await first(null);
  assert.equal(def.start, "2026-12-22T08:00:00.000Z");              // mardi 08:30 + 20 + 5 → 09:00
  assert.equal((await first({ bike: { marginMin: 15 } })).start, "2026-12-22T08:15:00.000Z");   // 08:30 + 35 → 09:15
  assert.equal((await first({ am: { start: "09:00", end: "12:00" } })).start, "2026-12-22T08:30:00.000Z");   // 09:00 + 25 → 09:30
  const d10 = await first({ delays: { urgent: { days: 10 } } });
  assert.equal(d10.dateLimite, "2026-12-31T08:00:00.000Z");
  assert.equal(def.dateLimite, "2026-12-28T08:00:00.000Z");
  assert.equal(d10.timeMax, "2027-01-14T08:00:00.000Z");            // searchEnd (10 j) + 14 j
  assert.equal(def.timeMax, "2027-01-11T08:00:00.000Z");
  const t = await setup({ mapsKey: null });
  try {
    assert.throws(() => t.svc.saveSettings({ rules: { delays: { urgent: { days: -1 } } } }), /Délai invalide/);
    assert.throws(() => t.svc.saveSettings({ rules: { am: { start: "9h" } } }), /Heure invalide/);
  } finally { await t.done(); }
});

test("dayView(requestId) : les événements « à confirmer » de la demande sont exclus de la tournée", async () => {
  const t = await setup({ mapsKey: null, google: fakeGoogle({ listCreated: true }) });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    await t.svc.prepareMail(r.id, [key(p.slots[0])]);
    const day = p.slots[0].dayKey;
    // le faux agenda renvoie les événements créés avec leur dateTime : la tournée sans exclusion les contient
    const avec = await t.svc.dayView(day);
    assert.equal(avec.stops.length, 1);
    const sans = await t.svc.dayView(day, p.slots[0], r.id);
    assert.equal(sans.stops.length, 0);
    assert.equal(sans.polylineVerte.length, 2);
    assert.deepEqual(sans.polylineRouge[1], [p.slots[0].place.lat, p.slots[0].place.lon]);
  } finally { await t.done(); }
});

test("previewMail : texte et destinataire identiques au brouillon, sans aucune écriture ; parseThreadLink", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    const keys = [key(p.slots[0]), key(p.slots[1])];
    const writes = () => t.auth.calls.filter((c) => c.method !== "GET").length;
    const before = writes();
    const pv = await t.svc.previewMail(r.id, keys);
    assert.equal(writes(), before, "aucune écriture (ni agenda ni brouillon)");
    assert.deepEqual(pv.to, ["durand@syndic.fr"]);
    assert.equal(pv.dansLeFil, true);
    assert.match(pv.subject, /^Re: /);
    assert.match(pv.body, /^Bonjour,/);
    await assert.rejects(() => t.svc.previewMail(r.id, []), /au moins un créneau/);
    await assert.rejects(() => t.svc.previewMail(r.id, ["2020-01-01T00:00:00.000Z"]), /Créneau inconnu/);
    await t.svc.prepareMail(r.id, keys);
    const mime = Buffer.from(calls(t.auth, "POST", GM + "/drafts")[0].body.message.raw, "base64url").toString("utf8");
    assert.match(mime, /^Subject: Re: Demande de visite STOUEN7/m);
    assert.equal(t.svc.parseThreadLink("https://mail.google.com/mail/u/0/#inbox/FMfcgzQXabc"), null);
    assert.equal(t.svc.parseThreadLink(THREAD.toUpperCase()), THREAD);
  } finally { await t.done(); }
});

test("réglages : saveSettings({ reset: true }) rétablit les valeurs par défaut (règles et modèle de mail)", async () => {
  const t = await setup({ mapsKey: null });
  try {
    await t.svc.saveSettings({ rules: { bike: { kmh: 20 } }, mailTemplate: "X {{creneaux}}" });
    assert.equal(t.svc.getSettings().rules.bike.kmh, 20);
    const s = await t.svc.saveSettings({ reset: true });
    assert.equal(s.rules.bike.kmh, config.rules.bike.kmh);
    assert.equal(s.rules.bike.coefficient, config.rules.bike.coefficient);
    assert.match(s.mailTemplate, /^Bonjour,/);
  } finally { await t.done(); }
});

test("updateRequest : champs corrigés, dateLimite recalculée, créneaux effacés, retour à « À planifier »", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    await t.svc.propose(r.id);
    assert.equal((await t.svc.list())[0].statut, "proposes");
    const u = await t.svc.updateRequest(r.id, { adresse: "12 rue de Constantinople 75008 Paris", urgence: "critique", duree: 90, gestionnaire: "Mme Martin", format: "site" });
    assert.equal(u.statut, "a_planifier");
    assert.deepEqual(u.creneaux, []);
    assert.equal(u.dateLimite.toISOString(), deadline("critique", u.dateDemande).toISOString());
    const back = (await t.svc.list())[0];
    assert.equal(back.adresse, "12 rue de Constantinople 75008 Paris");
    assert.equal(back.urgence, "critique");
    assert.equal(back.duree, 90);
    assert.equal(back.gestionnaire, "Mme Martin");
    assert.equal(back.creneaux.length, 0);
    assert.equal(back.code, "STOUEN7", "le code n'est pas modifiable");
    await assert.rejects(() => t.svc.updateRequest(r.id, { urgence: "x" }), /Urgence inconnue/);
    await assert.rejects(() => t.svc.updateRequest(r.id, { adresse: "" }), /Adresse manquante/);
  } finally { await t.done(); }
});

test("updateRequest : refusée quand le mail est préparé, confirmée ou annulée ; verrou par demande", async () => {
  const t = await setup({ mapsKey: null });
  try {
    const r = await t.svc.createRequest(input());
    const p = await t.svc.propose(r.id);
    await t.svc.prepareMail(r.id, [key(p.slots[0])]);
    await assert.rejects(() => t.svc.updateRequest(r.id, { adresse: "ailleurs" }), /Modification impossible : la demande est déjà en cours de validation/);
    await t.svc.cancel(r.id);
    await assert.rejects(() => t.svc.updateRequest(r.id, { adresse: "ailleurs" }), /Modification impossible/);
    const r2 = await t.svc.createRequest(input({ code: "AUTRE1" }));
    const [a, b] = await Promise.allSettled([t.svc.updateRequest(r2.id, { duree: 30 }), t.svc.updateRequest(r2.id, { duree: 45 })]);
    assert.equal([a, b].filter((x) => x.status === "rejected" && /déjà en cours/.test(x.reason.message)).length, 1);
  } finally { await t.done(); }
});
