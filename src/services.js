"use strict";
/* Orchestration de AGOA RDV : cycle de vie d'une demande de rdv, indépendant d'Electron (testable avec Node seul).
   a_planifier → (propose) proposes → (prepareMail) en_validation → (confirm) confirme ; (cancel) annule.

   Sûreté de l'agenda (agenda réel de Rémi) :
   - seules les méthodes prepareMail, confirm et cancel écrivent dans l'agenda, et toujours sur un clic de l'utilisateur ;
   - confirm et cancel ne touchent QUE les identifiants d'événements enregistrés dans la demande (r.events) ;
   - prepareMail crée d'abord le brouillon, puis les événements « à confirmer » ; si une création échoue,
     les événements déjà créés par cet appel sont supprimés et l'erreur est relancée (le brouillon reste, son id est noté).
   Aucun mail n'est envoyé : seuls des brouillons sont créés.

   Réglages (settings.json dans dataDir) : { rules: surcharges partielles de config.rules, mailTemplate }.
   Les règles fusionnées sont passées au planificateur ; la vitesse et le coefficient vélo s'appliquent aux estimations
   faites ici. Restent fixés par config.js (lus directement par rules.js / travel.js) : délais, marge de 5 min par trajet.
   Caches (géocodage, trajets) : JSON dans dataDir (geo-cache.json, travel-cache.json). */
const fs = require("fs");
const path = require("path");
const config = require("./config");
const { deadline, searchEnd, colorFor, addDays, parisDate } = require("./rules");
const { Geo, GeoError } = require("./geo");
const { Travel, haversineKm } = require("./travel");
const { Calendar, summaryFor, descriptionFor } = require("./calendar");
const { Gmail, countMessages, hasExternalReply, replySubject, draftLink, threadIdFromLink } = require("./gmail");
const { proposeSlots, dayKey, isTourPoint } = require("./planner");
const { proposalText, DEFAULT_TEMPLATE } = require("./mailtext");
const { Requests } = require("./requests");
const { GoogleAuth } = require("./google");
const { RagicClient, detectHost } = require("./ragic");
const { readConnections } = require("./connections");

const REPLY_EVERY_MS = 5 * 60 * 1000;
const LOOKAHEAD_DAYS = 14;                 // l'agenda est lu jusqu'à searchEnd + 14 jours (recherche hors délai)
const TRAVEL_CACHE_MS = config.rules.travelCacheDays * 86400000;

const s = (v) => (v == null ? "" : String(v));
const fail = (message, code = "invalid") => Object.assign(new Error(message), { code });
const slotKey = (slot) => new Date(slot.start).toISOString();
const ptKey = (p) => p.lat + "," + p.lon;
const isPlain = (v) => v && typeof v === "object" && !Array.isArray(v);
const isDraftMsg = (m) => (m.labels || []).includes("DRAFT");
const fromDomain = (m) => String(m.from && m.from.email || "").toLowerCase().endsWith("@" + config.allowedDomain);

/** Surcharges de règles : seules les clés connues de config.rules ; objets fusionnés sur un niveau ; valeurs contrôlées. */
function mergeRules(base, over) {
  const out = JSON.parse(JSON.stringify(base));
  for (const [k, v] of Object.entries(isPlain(over) ? over : {})) {
    if (!(k in config.rules)) continue;
    const ref = config.rules[k];
    if (isPlain(ref) && isPlain(v)) {
      out[k] = Object.assign(isPlain(out[k]) ? out[k] : {}, ...Object.entries(v).filter(([kk]) => kk in ref).map(([kk, vv]) => ({ [kk]: check(k + "." + kk, ref[kk], vv) })));
    } else if (!isPlain(ref)) out[k] = check(k, ref, v);
  }
  return out;
}
function check(name, ref, v) {
  if (typeof ref === "number") {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || (n === 0 && /kmh|coefficient/.test(name))) throw fail("Réglage invalide : " + name);
    return n;
  }
  if (typeof ref === "string" && /^\d{2}:\d{2}$/.test(ref) && !/^\d{2}:\d{2}$/.test(s(v))) throw fail("Heure invalide (HH:MM) : " + name);
  return v;
}

/** Estimation vélo avec les réglages : vol d'oiseau × coefficient, à la vitesse donnée, minute supérieure. */
const makeEstimate = (bike) => (a, b) => {
  const km = haversineKm(a, b) * bike.coefficient;
  return km === 0 ? 0 : Math.ceil((km / bike.kmh) * 60 - 1e-9);
};

class Services {
  /**
   * @param {object} o
   * @param {object} o.vault         coffre (get/set/remove)
   * @param {object} [o.googleClient] { clientId, clientSecret } (ignoré si `auth` est fourni)
   * @param {object} [o.auth]        GoogleAuth (ou faux dans les tests)
   * @param {object} [o.ragic]       RagicClient ; sinon construit depuis les connexions du lanceur
   * @param {object} [o.connections] connexions du lanceur (défaut : readConnections())
   * @param {Function} [o.fetchImpl] fetch (BAN, Routes, Ragic, Google)
   * @param {() => Date} [o.now]
   * @param {string} [o.dataDir]     dossier des réglages et des caches
   * @param {Function} [o.openExternal] ouverture du navigateur (connexion Google)
   * @param {Function} [o.log]
   */
  constructor({ vault, googleClient, auth, ragic, connections, fetchImpl, now, dataDir, openExternal, log } = {}) {
    this.vault = vault; this.fetchImpl = fetchImpl; this.now = now || (() => new Date());
    this.dataDir = dataDir || null; this.log = log || ((...a) => console.error("[AGOA RDV]", ...a));
    this.ragic = ragic || null;
    this.connections = ragic ? null : (connections === undefined ? readConnections() : connections);
    const gc = googleClient || {};
    this.auth = auth || new GoogleAuth({ clientId: gc.clientId, clientSecret: gc.clientSecret, allowedDomain: config.allowedDomain, openExternal, vault, fetchImpl });
    this.gmail = new Gmail({ auth: this.auth });
    this.reqs = null; this._agenceP = null; this._timer = null;
    this.geoCache = this._loadMap("geo-cache.json");
    this.travelCache = this._loadMap("travel-cache.json");
    this.geo = new Geo({ fetchImpl, cache: this.geoCache });
  }

  /* ---------- fichiers ---------- */
  _file(name) { return this.dataDir ? path.join(this.dataDir, name) : null; }
  _loadMap(name) {
    const f = this._file(name);
    try { return f ? new Map(Object.entries(JSON.parse(fs.readFileSync(f, "utf8")))) : new Map(); } catch (e) { return new Map(); }
  }
  _saveCaches() {
    if (!this.dataDir) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this._file("geo-cache.json"), JSON.stringify(Object.fromEntries(this.geoCache)));
      const t = this.now().getTime();
      const fresh = [...this.travelCache].filter(([, e]) => e && t - e.t < TRAVEL_CACHE_MS);
      fs.writeFileSync(this._file("travel-cache.json"), JSON.stringify(Object.fromEntries(fresh)));
    } catch (e) { this.log("caches non enregistrés :", e.message); }
  }
  _readSettings() {
    const f = this._file("settings.json");
    try { const j = f ? JSON.parse(fs.readFileSync(f, "utf8")) : {}; return isPlain(j) ? j : {}; } catch (e) { return {}; }
  }

  /* ---------- réglages ---------- */
  getSettings() {
    const saved = this._readSettings();
    let rules;
    try { rules = mergeRules(config.rules, saved.rules); } catch (e) { this.log("réglages ignorés :", e.message); rules = mergeRules(config.rules, {}); }
    return { rules, mailTemplate: s(saved.mailTemplate) || DEFAULT_TEMPLATE };
  }
  saveSettings(obj) {
    if (!isPlain(obj)) throw fail("Réglages invalides.");
    if (!this.dataDir) throw fail("Dossier de données indisponible.");
    const saved = this._readSettings();
    const rules = isPlain(saved.rules) ? saved.rules : {};
    if (obj.rules !== undefined) {
      if (!isPlain(obj.rules)) throw fail("Réglages invalides.");
      mergeRules(config.rules, obj.rules);   // contrôle (lève si invalide)
      for (const [k, v] of Object.entries(obj.rules)) {
        if (!(k in config.rules)) continue;
        rules[k] = isPlain(v) && isPlain(rules[k]) ? Object.assign({}, rules[k], v) : v;
      }
    }
    const next = { rules, mailTemplate: obj.mailTemplate !== undefined ? s(obj.mailTemplate) : s(saved.mailTemplate) };
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this._file("settings.json"), JSON.stringify(next, null, 2));
    return this.getSettings();
  }
  rules() { return this.getSettings().rules; }

  /* ---------- connexions ---------- */
  async _requests() {
    if (this.reqs) return this.reqs;
    if (!this.ragic) {
      const r = this.connections && this.connections.ragic;
      if (!r || !r.key) throw fail("Ragic non configuré : ouvrez le lanceur AGOA pour enregistrer la clé.", "ragic");
      const apname = r.apname || config.ragic.apname;
      const host = r.host || await detectHost(r.key, { apname, hosts: config.ragic.hosts, probePath: config.ragic.immeubles.path, fetchImpl: this.fetchImpl });
      this.ragic = new RagicClient({ host, apname, apiKey: r.key, fetchImpl: this.fetchImpl });
    }
    this.reqs = new Requests({ ragic: this.ragic, config });
    return this.reqs;
  }
  async _get(id) {
    const r = await (await this._requests()).get(id);
    if (!r) throw fail("Demande introuvable : " + id, "not_found");
    return r;
  }
  _travel() { return new Travel({ apiKey: this.vault.get("maps_key") || "", fetchImpl: this.fetchImpl, cache: this.travelCache, now: this.now }); }
  _calendar(agence) { return new Calendar({ auth: this.auth, calendarId: config.calendarId, agence }); }

  /** Lieu de l'agence (départ et retour), géocodé une fois par adresse. */
  async _agence(rules) {
    const adr = rules.agencyAddress;
    if (!this._agenceP || this._agenceP.adr !== adr) {
      const p = this.geo.locate(adr).catch((e) => {
        this._agenceP = null;
        if (e instanceof GeoError && e.code === "not_found") throw fail("Adresse de l'agence non reconnue : vérifiez les réglages.", "not_found");
        throw e;
      });
      this._agenceP = { adr, p };
    }
    return this._agenceP.p;
  }

  async state() {
    const ragic = !!(this.ragic || (this.connections && this.connections.ragic && this.connections.ragic.key));
    let champsManquants = [];
    if (ragic) { try { champsManquants = await (await this._requests()).checkSchema(); } catch (e) { this.log("schéma RDV illisible :", e.message); } }
    return { google: !!this.auth.signedIn(), ragic, mapsKey: !!this.vault.get("maps_key"), champsManquants };
  }
  setMapsKey(key) {
    const k = s(key).trim();
    if (!k) throw fail("Clé Google Maps vide.");
    this.vault.set("maps_key", k);
    return true;
  }
  /** Connexion Google ; la vérification des réponses est relancée aussitôt si la minuterie tourne. */
  async signIn() {
    const u = await this.auth.signIn();
    if (this._timer) this._timer.tick();
    return u;
  }
  signOut() { return this.auth.signOut(); }
  recentThreads(q) { return this.gmail.recentThreads({ q }); }

  /* ---------- demandes ---------- */
  async lookup(code) { return (await this._requests()).immeuble(code); }
  async list() { return (await this._requests()).list(); }

  async createRequest(input) {
    const i = input || {}, L = config.labels, rules = this.rules();
    const format = i.format || "site", urgence = i.urgence;
    if (!L.format[format]) throw fail("Format inconnu : " + format);
    if (!L.urgence[urgence]) throw fail("Urgence inconnue : " + urgence);
    const code = s(i.code).trim(), adresse = s(i.adresse).trim();
    if (!code) throw fail("Code immeuble manquant.");
    if (!adresse && format !== "visio") throw fail("Adresse manquante.");
    let threadId = "";
    if (s(i.threadId).trim()) {
      threadId = threadIdFromLink(i.threadId);
      if (!threadId) throw fail("Identifiant de fil Gmail invalide : choisissez le fil dans la liste.");
    } else if (s(i.lienMail).trim()) threadId = threadIdFromLink(i.lienMail) || "";
    const dateDemande = i.dateDemande ? new Date(i.dateDemande) : this.now();
    if (isNaN(dateDemande)) throw fail("Date de la demande invalide.");
    const duree = Number(i.duree) > 0 ? Math.round(Number(i.duree)) : (format === "ag" ? rules.agMinutes : rules.defaultDuration);
    const user = this.auth.user && this.auth.user();
    const r = {
      code, adresse, format, urgence, duree, dateDemande, dateLimite: deadline(urgence, dateDemande),
      origine: L.origine[i.origine] ? i.origine : (threadId ? "mail" : "tel"), lienMail: s(i.lienMail).trim(), threadId,
      contacts: s(i.contacts).trim(), gestionnaire: s(i.gestionnaire).trim(), emailGest: s(i.emailGest).trim(), telGest: s(i.telGest).trim(),
      codePorte: s(i.codePorte).trim(), objet: s(i.objet).trim(), statut: "a_planifier", creneaux: [], retenu: null, events: {},
      draftId: "", nbMessagesAuBrouillon: 0, saisiPar: s(i.saisiPar).trim() || (user && user.email) || "", notes: s(i.notes)
    };
    return (await this._requests()).save(r);
  }

  /** Arrêts de l'agenda de [from, to[ rangés par jour (Paris). */
  async _stops(from, to, agence) {
    const cal = this._calendar(agence);
    const stops = await cal.toStops(await cal.list(from, to), this.geo);
    const byDay = new Map();
    for (const st of stops) { const k = dayKey(st.start); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(st); }
    return { stops, byDay };
  }

  /** Propose des créneaux. Adresse non reconnue : GeoError « not_found » relancée, rien n'est écrit. */
  async propose(id) {
    const reqs = await this._requests();
    const r = await this._get(id);
    if (Object.keys(r.events || {}).length) throw fail("Des événements sont déjà dans l'agenda pour cette demande : annulez-la avant de proposer d'autres créneaux.");
    if (r.statut === "confirme" || r.statut === "annule") throw fail("Demande déjà " + (r.statut === "confirme" ? "confirmée." : "annulée."));
    const rules = this.rules(), now = this.now();
    const agence = await this._agence(rules);
    const place = r.format === "visio" ? agence : await this.geo.locate(r.adresse);
    const dateDemande = r.dateDemande instanceof Date && !isNaN(r.dateDemande) ? r.dateDemande : now;
    const { byDay } = await this._stops(now, addDays(searchEnd(r.urgence, dateDemande), LOOKAHEAD_DAYS), agence);

    const travel = this._travel(), estimate = makeEstimate(rules.bike);
    const first = async (a, b) => { const c = travel._cached(a, b); return c !== null ? c : estimate(a, b); };
    const refine = travel.apiKey ? async (pairs) => {
      const o = new Map(), d = new Map();
      for (const [a, b] of pairs) { o.set(ptKey(a), a); d.set(ptKey(b), b); }
      const os = [...o.values()], ds = [...d.values()];
      const m = await travel.matrix(os, ds);
      const oi = new Map(os.map((p, i) => [ptKey(p), i])), di = new Map(ds.map((p, j) => [ptKey(p), j]));
      return {
        source: m.source,
        travel: async (a, b) => {
          const i = oi.get(ptKey(a)), j = di.get(ptKey(b));
          if (i === undefined || j === undefined) throw new Error("trajet hors matrice");
          return m.min[i][j];
        }
      };
    } : undefined;

    const res = await proposeSlots({ request: { ...r, dateDemande }, place, stopsByDay: byDay, travel: first, now, agence, rules, count: 3, refine });
    this._saveCaches();
    const slots = res.slots.map((x) => ({ ...x, place }));   // lieu du rdv porté par le créneau (tracé rouge de dayView)
    await reqs.save({ ...r, creneaux: slots, statut: slots.length ? "proposes" : r.statut });
    return { slots, horsDelai: res.horsDelai, message: res.message };
  }

  /** Journée : arrêts, tracé vert de la tournée (agence → arrêts → agence), tracé rouge p → x → n pour un créneau. */
  async dayView(key, slot) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s(key));
    if (!m) throw fail("Jour invalide : " + key);
    const [y, mo, d] = m.slice(1).map(Number);
    const rules = this.rules(), agence = await this._agence(rules);
    const { stops } = await this._stops(parisDate(y, mo, d, 0, 0), parisDate(y, mo, d + 1, 0, 0), agence);
    const pts = stops.filter((x) => isTourPoint(x) && dayKey(x.start) === key).sort((a, b) => a.start - b.start).map((x) => x.place);
    const tour = [agence, ...pts, agence];
    const travel = this._travel();
    const polylineVerte = (await travel.route(tour)).polyline;
    let polylineRouge = null;
    if (slot) {
      const x = slot.place;
      if (!x || typeof x.lat !== "number" || typeof x.lon !== "number") throw fail("Lieu du créneau inconnu : relancez la recherche de créneaux.");
      const i = Math.min(Math.max(Number(slot.insertAt) || 1, 1), tour.length - 1);
      polylineRouge = (await travel.route([tour[i - 1], x, tour[i]])).polyline;
    }
    this._saveCaches();
    return { stops, polylineVerte, polylineRouge };
  }

  /** Supprime des événements créés par l'application ; renvoie ceux qui n'ont pas pu l'être ({ clé: id }). */
  async _removeEvents(entries) {
    const cal = this._calendar(null), failed = {};
    for (const [k, id] of entries) {
      try { await cal.remove(id); } catch (e) { failed[k] = id; this.log("événement non supprimé", id, e.message); }
    }
    return failed;
  }

  /** Brouillon de proposition + un événement « à confirmer » par créneau choisi ; statut en_validation. */
  async prepareMail(id, slotKeys) {
    const reqs = await this._requests();
    const r = await this._get(id);
    if (Object.keys(r.events || {}).length || r.statut === "en_validation" || r.statut === "confirme") throw fail("Le mail a déjà été préparé pour cette demande.");
    if (r.statut === "annule") throw fail("Demande annulée.");
    const keys = [...new Set(Array.isArray(slotKeys) ? slotKeys.map(s) : [])];
    if (!keys.length) throw fail("Choisissez au moins un créneau.");
    const slots = keys.map((k) => {
      const x = (r.creneaux || []).find((c) => slotKey(c) === k);
      if (!x) throw fail("Créneau inconnu pour cette demande : " + k);
      return x;
    }).sort((a, b) => a.start - b.start);

    const { subject, body } = proposalText(r, slots, this.getSettings().mailTemplate);
    let args, thread = null;
    if (r.threadId) {
      thread = await this.gmail.getThread(r.threadId);
      const sent = thread.messages.filter((x) => !isDraftMsg(x));
      const ext = sent.filter((x) => !fromDomain(x));
      const last = ext[ext.length - 1];
      const to = last ? [last.from.email] : (r.emailGest ? [r.emailGest] : []);
      if (!to.length) throw fail("E-mail du gestionnaire manquant");
      const ref = last || sent[sent.length - 1];
      args = { to, subject: replySubject(thread.objet || subject), body, threadId: r.threadId, inReplyTo: ref && ref.messageId || undefined };
    } else {
      if (!r.emailGest) throw fail("E-mail du gestionnaire manquant");
      args = { to: [r.emailGest], subject, body };
    }

    // (a) brouillon d'abord
    const draft = await this.gmail.createDraft(args);
    // (b) événements « à confirmer » ; (c) en cas d'échec : retrait de ceux créés par cet appel
    const cal = this._calendar(null), created = {};
    const short = ["À confirmer — proposé par AGOA RDV", r.adresse && "Adresse : " + r.adresse, r.lienMail && "Lien du mail : " + r.lienMail].filter(Boolean).join("\n");
    try {
      for (const x of slots) {
        const ev = await cal.insert({ summary: summaryFor(r), description: short, location: r.adresse || undefined, start: new Date(x.start), end: new Date(x.end), colorId: colorFor(r.format, false) });
        if (!ev || !ev.id) throw fail("L'agenda n'a pas renvoyé l'identifiant de l'événement créé.", "google");
        created[slotKey(x)] = ev.id;
      }
    } catch (e) {
      const left = await this._removeEvents(Object.entries(created));
      try { await reqs.save({ ...r, draftId: draft.draftId || "", events: left }); } catch (e2) { this.log("demande non mise à jour :", e2.message); }
      throw e;
    }
    // (d) enregistrement
    let nb = 0;
    if (r.threadId) {
      try { nb = countMessages(await this.gmail.getThread(r.threadId)); }
      catch (e) { this.log("fil non relu après le brouillon :", e.message); nb = countMessages(thread); }   // brouillons exclus : même compte
    }
    try { await reqs.save({ ...r, events: created, draftId: draft.draftId || "", nbMessagesAuBrouillon: nb, statut: "en_validation" }); }
    catch (e) { throw await this._undoPrepare(created, e); }
    return { draftLink: draftLink(draft.messageId) };
  }
  async _undoPrepare(created, err) {
    const left = await this._removeEvents(Object.entries(created));
    if (Object.keys(left).length) err.message += " — événements à supprimer à la main dans l'agenda : " + Object.values(left).join(", ");
    return err;
  }

  /** Demandes en validation dont le fil contient une réponse extérieure arrivée après le brouillon (statut inchangé). */
  async checkReplies() {
    const out = [];
    for (const r of await this.list()) {
      if (r.statut !== "en_validation" || !r.threadId) continue;
      try { if (hasExternalReply(await this.gmail.getThread(r.threadId), r.nbMessagesAuBrouillon, config.allowedDomain)) out.push(r.id); }
      catch (e) { this.log("fil illisible pour la demande", r.id, e.message); }
    }
    return out;
  }

  /** Vérifie les réponses tout de suite puis toutes les 5 min (seulement si connecté à Google). onReplies(ids). */
  async startReplyTimer(onReplies, timers = { setInterval, clearInterval }) {
    this.stopReplyTimer();
    const tick = async () => {
      if (!this.auth.signedIn()) return;
      try { onReplies(await this.checkReplies()); } catch (e) { this.log("vérification des réponses :", e.message); }
    };
    const handle = timers.setInterval(tick, REPLY_EVERY_MS);
    if (handle && typeof handle.unref === "function") handle.unref();
    this._timer = { handle, clear: timers.clearInterval, tick };
    await tick();
  }
  stopReplyTimer() { if (this._timer) { this._timer.clear(this._timer.handle); this._timer = null; } }

  /** Confirme un créneau : événement retenu passé en couleur « confirmé » avec la description complète ; les autres supprimés. */
  async confirm(id, key) {
    const reqs = await this._requests();
    const r = await this._get(id);
    if (r.statut !== "en_validation" && r.statut !== "confirme") throw fail("Préparez d'abord le mail de proposition.");
    const k = s(key), evId = (r.events || {})[k];
    const slot = (r.creneaux || []).find((c) => slotKey(c) === k);
    if (!evId || !slot) throw fail("Créneau inconnu pour cette demande : " + k);
    await this._calendar(null).patch(evId, { colorId: colorFor(r.format, true), description: descriptionFor(r) });
    const failed = await this._removeEvents(Object.entries(r.events).filter(([kk]) => kk !== k));
    await reqs.save({ ...r, events: { [k]: evId, ...failed }, retenu: slot, statut: "confirme" });
    const n = Object.keys(failed).length;
    if (n) throw fail(`Créneau confirmé, mais ${n} événement(s) non retenu(s) n'ont pas pu être supprimés : réessayez.`, "partial");
    return true;
  }

  /** Annule : supprime tous les événements de la demande (et eux seuls), statut annule. */
  async cancel(id) {
    const reqs = await this._requests();
    const r = await this._get(id);
    const failed = await this._removeEvents(Object.entries(r.events || {}));
    const n = Object.keys(failed).length;
    await reqs.save({ ...r, events: failed, statut: n ? r.statut : "annule" });
    if (n) throw fail(`${n} événement(s) n'ont pas pu être supprimés de l'agenda : réessayez.`, "partial");
    return true;
  }
}

/** Méthodes exposées par IPC (canal « rdv:<méthode> »). */
const IPC_METHODS = ["state", "lookup", "list", "createRequest", "propose", "dayView", "prepareMail", "checkReplies", "confirm", "cancel",
  "setMapsKey", "getSettings", "saveSettings", "signIn", "signOut", "recentThreads"];

module.exports = { Services, IPC_METHODS, mergeRules, makeEstimate, slotKey };
