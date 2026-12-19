"use strict";
/* Orchestration de AGOA RDV : cycle de vie d'une demande de rdv, indépendant d'Electron (testable avec Node seul).
   a_planifier → (propose) proposes → (prepareMail) en_validation → (confirm) confirme ; (cancel) annule.

   Sûreté de l'agenda (agenda réel de Rémi) :
   - seules les méthodes prepareMail, confirm et cancel écrivent dans l'agenda, et toujours sur un clic de l'utilisateur ;
   - une seule écriture à la fois par demande (verrou en mémoire) : un second appel concurrent est refusé ;
   - les événements créés portent extendedProperties.private.agoaRdv = id de la demande ; confirm et cancel ne touchent
     QUE les ids de r.events, et seulement après avoir relu l'événement et vérifié cette marque ;
   - prepareMail crée d'abord le brouillon, puis les événements « à confirmer » ; si une création ou l'enregistrement
     échoue, les événements créés par cet appel et le brouillon sont supprimés et l'erreur est relancée.
   Aucun mail n'est envoyé : seuls des brouillons sont créés.

   Réglages (settings.json dans dataDir) : { rules: surcharges partielles de config.rules, mailTemplate }.
   Les règles fusionnées (horaires, délais, marge, vitesse vélo…) sont passées au planificateur et à deadline/searchEnd ;
   la vitesse et le coefficient vélo s'appliquent aux estimations faites ici. Seul le repli interne de travel.matrix
   (paire non servie par Google) reste estimé avec la vitesse de config.js.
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
/** Marque posée par l'application sur ses événements : id de la demande (extendedProperties.private.agoaRdv). */
const marker = (ev) => s(ev && ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.agoaRdv);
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
  if (/^delays\./.test(name)) {
    if (v === null && ref === null) return null;
    const ok = isPlain(v) && ((Number(v.hours) > 0 && Object.keys(v).length === 1) || (Number(v.days) > 0 && Object.keys(v).length === 1));
    if (!ok) throw fail("Délai invalide : " + name);
    return v.hours ? { hours: Number(v.hours) } : { days: Number(v.days) };
  }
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
    this._locks = new Set();   // demandes en cours d'écriture (propose, prepareMail, confirm, cancel)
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
    if (obj.reset === true) {   // « Valeurs par défaut » : règles et modèle de mail reviennent à leurs valeurs d'origine
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this._file("settings.json"), JSON.stringify({ rules: {}, mailTemplate: "" }, null, 2));
      return this.getSettings();
    }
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
      code, adresse, format, urgence, duree, dateDemande, dateLimite: deadline(urgence, dateDemande, rules),
      origine: L.origine[i.origine] ? i.origine : (threadId ? "mail" : "tel"), lienMail: s(i.lienMail).trim(), threadId,
      contacts: s(i.contacts).trim(), gestionnaire: s(i.gestionnaire).trim(), emailGest: s(i.emailGest).trim(), telGest: s(i.telGest).trim(),
      codePorte: s(i.codePorte).trim(), objet: s(i.objet).trim(), statut: "a_planifier", creneaux: [], retenu: null, events: {},
      draftId: "", nbMessagesAuBrouillon: 0, saisiPar: s(i.saisiPar).trim() || (user && user.email) || "", notes: s(i.notes)
    };
    return (await this._requests()).save(r);
  }

  /** Arrêts de l'agenda de [from, to[ rangés par jour (Paris). */
  async _stops(from, to, agence, exclude) {
    const cal = this._calendar(agence);
    let events = await cal.list(from, to);
    if (exclude) events = events.filter((ev) => !exclude(ev));
    const stops = await cal.toStops(events, this.geo);
    const byDay = new Map();
    for (const st of stops) { const k = dayKey(st.start); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(st); }
    return { stops, byDay };
  }

  /** Une seule opération d'écriture à la fois par demande (les appels IPC arrivent en parallèle) : la seconde est refusée. */
  async _exclusive(id, fn) {
    const k = s(id);
    if (this._locks.has(k)) throw fail("Opération déjà en cours pour cette demande", "busy");
    this._locks.add(k);
    try { return await fn(); } finally { this._locks.delete(k); }
  }
  propose(id) { return this._exclusive(id, () => this._propose(id)); }
  prepareMail(id, slotKeys) { return this._exclusive(id, () => this._prepareMail(id, slotKeys)); }
  confirm(id, key) { return this._exclusive(id, () => this._confirm(id, key)); }
  cancel(id) { return this._exclusive(id, () => this._cancel(id)); }

  /** Propose des créneaux. Adresse non reconnue : GeoError « not_found » relancée, rien n'est écrit. */
  async _propose(id) {
    const reqs = await this._requests();
    const r = await this._get(id);
    if (Object.keys(r.events || {}).length) throw fail("Des événements sont déjà dans l'agenda pour cette demande : annulez-la avant de proposer d'autres créneaux.");
    if (r.statut === "confirme" || r.statut === "annule") throw fail("Demande déjà " + (r.statut === "confirme" ? "confirmée." : "annulée."));
    const rules = this.rules(), now = this.now();
    const agence = await this._agence(rules);
    const place = r.format === "visio" ? agence : await this.geo.locate(r.adresse);
    const dateDemande = r.dateDemande instanceof Date && !isNaN(r.dateDemande) ? r.dateDemande : now;
    const { byDay } = await this._stops(now, addDays(searchEnd(r.urgence, dateDemande, rules), LOOKAHEAD_DAYS), agence);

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

  /** Journée : arrêts, tracé vert de la tournée (agence → arrêts → agence), tracé rouge p → x → n pour un créneau.
      `requestId` : les événements « à confirmer » de cette demande (ids de r.events ou marqués agoaRdv = id) sont exclus,
      pour que `slot.insertAt` corresponde à la tournée vue par le planificateur. */
  async dayView(key, slot, requestId) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s(key));
    if (!m) throw fail("Jour invalide : " + key);
    const [y, mo, d] = m.slice(1).map(Number);
    const rules = this.rules(), agence = await this._agence(rules);
    let exclude = null;
    if (requestId) {
      const r = await this._get(requestId), ids = new Set(Object.values(r.events || {})), rid = s(r.id);
      exclude = (ev) => ids.has(ev.id) || marker(ev) === rid;
    }
    const { stops } = await this._stops(parisDate(y, mo, d, 0, 0), parisDate(y, mo, d + 1, 0, 0), agence, exclude);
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

  /** Corrige une demande avant toute proposition au gestionnaire (« À planifier » ou « Créneaux proposés »).
      Les créneaux sont effacés (ils ne correspondent plus) et la demande revient à « À planifier ». */
  updateRequest(id, patch) { return this._exclusive(id, () => this._updateRequest(id, patch)); }
  async _updateRequest(id, patch) {
    const r = await this._get(id), p = patch || {}, L = config.labels, rules = this.rules();
    if (r.statut !== "a_planifier" && r.statut !== "proposes") throw fail("Modification impossible : la demande est déjà " + (L.statut[r.statut] || r.statut).toLowerCase() + ".");
    if (Object.keys(r.events || {}).length) throw fail("Modification impossible : des événements sont déjà dans l'agenda pour cette demande.");
    const has = (k) => p[k] !== undefined;
    const next = { ...r };
    for (const k of ["adresse", "contacts", "gestionnaire", "emailGest", "telGest", "codePorte", "objet"]) if (has(k)) next[k] = s(p[k]).trim();
    if (has("format")) { if (!L.format[p.format]) throw fail("Format inconnu : " + p.format); next.format = p.format; }
    if (has("urgence")) { if (!L.urgence[p.urgence]) throw fail("Urgence inconnue : " + p.urgence); next.urgence = p.urgence; }
    if (has("duree")) { const d = Math.round(Number(p.duree)); if (!(d > 0)) throw fail("Durée invalide."); next.duree = d; }
    if (!next.adresse && next.format !== "visio") throw fail("Adresse manquante.");
    const dd = r.dateDemande instanceof Date && !isNaN(r.dateDemande) ? r.dateDemande : this.now();
    next.dateLimite = deadline(next.urgence, dd, rules);
    next.creneaux = []; next.retenu = null; next.statut = "a_planifier";
    return (await this._requests()).save(next);
  }

  /** Supprime des événements créés par l'application ; renvoie ceux qui n'ont pas pu l'être ({ clé: id }).
      `requestId` : chaque événement est relu et n'est supprimé que s'il porte la marque de cette demande
      (le champ Ragic « Événements Google » est modifiable à la main) ; sinon il est laissé intact et compté en échec. */
  async _removeEvents(entries, requestId) {
    const cal = this._calendar(null), failed = {};
    for (const [k, id] of entries) {
      try {
        if (requestId !== undefined) {
          const ev = await cal.get(id);
          if (!ev) continue;   // déjà supprimé
          if (marker(ev) !== s(requestId)) { failed[k] = id; this.log("événement", id, "non créé par AGOA RDV pour la demande", requestId, ": laissé intact"); continue; }
        }
        await cal.remove(id);
      } catch (e) { failed[k] = id; this.log("événement non supprimé", id, e.message); }
    }
    return failed;
  }

  /** Brouillon de proposition + un événement « à confirmer » par créneau choisi ; statut en_validation. */
  async _prepareMail(id, slotKeys) {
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

    const { args, thread } = await this._mailArgs(r, slots);

    // (a) brouillon d'abord
    const draft = await this.gmail.createDraft(args);
    // (b) événements « à confirmer » ; (c) en cas d'échec : retrait de ceux créés par cet appel
    const cal = this._calendar(null), created = {};
    const short = ["À confirmer — proposé par AGOA RDV", r.adresse && "Adresse : " + r.adresse, r.lienMail && "Lien du mail : " + r.lienMail].filter(Boolean).join("\n");
    try {
      for (const x of slots) {
        const ev = await cal.insert({ summary: summaryFor(r), description: short, location: r.adresse || undefined, start: new Date(x.start), end: new Date(x.end), colorId: colorFor(r.format, false), extendedProperties: { private: { agoaRdv: s(r.id) } } });
        if (!ev || !ev.id) throw fail("L'agenda n'a pas renvoyé l'identifiant de l'événement créé.", "google");
        created[slotKey(x)] = ev.id;
      }
    } catch (e) {
      const left = await this._removeEvents(Object.entries(created));
      const kept = await this._dropDraft(draft);
      if (kept || Object.keys(left).length) {
        try { await reqs.save({ ...r, draftId: kept, events: left }); } catch (e2) { this.log("demande non mise à jour :", e2.message); }
      }
      throw e;
    }
    // (d) enregistrement
    let nb = 0;
    if (r.threadId) {
      try { nb = countMessages(await this.gmail.getThread(r.threadId)); }
      catch (e) { this.log("fil non relu après le brouillon :", e.message); nb = countMessages(thread); }   // brouillons exclus : même compte
    }
    try { await reqs.save({ ...r, events: created, draftId: draft.draftId || "", nbMessagesAuBrouillon: nb, statut: "en_validation" }); }
    catch (e) {
      const left = await this._removeEvents(Object.entries(created));
      const kept = await this._dropDraft(draft);
      if (Object.keys(left).length) e.message += " — événements à supprimer à la main dans l'agenda : " + Object.values(left).join(", ");
      if (kept) e.message += " — brouillon Gmail à supprimer à la main";
      throw e;
    }
    return { draftLink: draftLink(draft.messageId) };
  }
  /** Texte et destinataire du brouillon pour des créneaux donnés (lecture seule : lit le fil Gmail s'il existe). */
  async _mailArgs(r, slots) {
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
    return { args, thread };
  }
  /** Aperçu du mail avant création (aucune écriture) : { subject, body, to, dansLeFil }. */
  async previewMail(id, slotKeys) {
    const r = await this._get(id);
    const keys = [...new Set(Array.isArray(slotKeys) ? slotKeys.map(s) : [])];
    if (!keys.length) throw fail("Choisissez au moins un créneau.");
    const slots = keys.map((k) => {
      const x = (r.creneaux || []).find((c) => slotKey(c) === k);
      if (!x) throw fail("Créneau inconnu pour cette demande : " + k);
      return x;
    }).sort((a, b) => a.start - b.start);
    const { args } = await this._mailArgs(r, slots);
    return { subject: args.subject, body: args.body, to: args.to, dansLeFil: !!args.threadId };
  }
  /** Identifiant de fil Gmail d'un lien collé (null si le lien n'en contient pas) : une seule implémentation, côté principal. */
  parseThreadLink(link) { return threadIdFromLink(link); }

  /** Retire le brouillon créé par un prepareMail qui a échoué (rien n'est envoyé) ; renvoie son id s'il n'a pas pu l'être. */
  async _dropDraft(draft) {
    if (!draft || !draft.draftId) return "";
    try { await this.gmail.deleteDraft(draft.draftId); return ""; }
    catch (e) { this.log("brouillon non supprimé", draft.draftId, e.message); return draft.draftId; }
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
  async _confirm(id, key) {
    const reqs = await this._requests();
    const r = await this._get(id);
    if (r.statut !== "en_validation" && r.statut !== "confirme") throw fail("Préparez d'abord le mail de proposition.");
    const k = s(key), evId = (r.events || {})[k];
    const slot = (r.creneaux || []).find((c) => slotKey(c) === k);
    if (!evId || !slot) throw fail("Créneau inconnu pour cette demande : " + k);
    // déjà confirmée : seul le créneau retenu est accepté (nouvel essai = fin du nettoyage, jamais un autre choix)
    if (r.statut === "confirme" && (!r.retenu || slotKey(r.retenu) !== k)) throw fail("Demande déjà confirmée sur un autre créneau.");
    const cal = this._calendar(null);
    const ev = await cal.get(evId);
    if (!ev) throw fail("L'événement à confirmer n'existe plus dans l'agenda.", "not_found");
    if (marker(ev) !== s(r.id)) throw fail("Cet événement n'a pas été créé par AGOA RDV pour cette demande : rien n'est modifié.", "foreign");
    await cal.patch(evId, { colorId: colorFor(r.format, true), description: descriptionFor(r) });
    const failed = await this._removeEvents(Object.entries(r.events).filter(([kk]) => kk !== k), r.id);
    await reqs.save({ ...r, events: { [k]: evId, ...failed }, retenu: slot, statut: "confirme" });
    const n = Object.keys(failed).length;
    if (n) throw fail(`Créneau confirmé, mais ${n} événement(s) non retenu(s) n'ont pas pu être supprimés : réessayez.`, "partial");
    return true;
  }

  /** Annule : supprime tous les événements de la demande (et eux seuls), statut annule. */
  async _cancel(id) {
    const reqs = await this._requests();
    const r = await this._get(id);
    const failed = await this._removeEvents(Object.entries(r.events || {}), r.id);
    const n = Object.keys(failed).length;
    await reqs.save({ ...r, events: failed, statut: n ? r.statut : "annule" });
    if (n) throw fail(`${n} événement(s) n'ont pas pu être supprimés de l'agenda : réessayez.`, "partial");
    return true;
  }
}

/** Méthodes exposées par IPC (canal « rdv:<méthode> »). */
const IPC_METHODS = ["state", "lookup", "list", "createRequest", "propose", "dayView", "prepareMail", "checkReplies", "confirm", "cancel",
  "setMapsKey", "getSettings", "saveSettings", "signIn", "signOut", "recentThreads", "previewMail", "parseThreadLink", "updateRequest"];

module.exports = { Services, IPC_METHODS, mergeRules, makeEstimate, slotKey };
