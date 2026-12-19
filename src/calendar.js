"use strict";
/* Google Agenda : lire, créer, modifier, supprimer ; lecture des événements en « arrêts » de tournée.
   L'agence (Place) est injectée : une visio a lieu au bureau, sans géocoder à chaque lecture. */
const config = require("./config");
const { kindFromColor, parisParts } = require("./rules");
const { GeoError } = require("./geo");

const TZ = config.timeZone;
const API = "https://www.googleapis.com/calendar/v3/calendars/";

/** « 2026-12-22T10:00:00+01:00 » : heure murale de Paris avec son décalage. */
function toParisIso(date) {
  const p = parisParts(date);
  const wall = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
  const off = Math.round((wall - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  const sign = off < 0 ? "-" : "+", a = Math.abs(off);
  const z = (n) => String(n).padStart(2, "0");
  return `${p.y}-${z(p.m)}-${z(p.d)}T${z(p.hh)}:${z(p.mm)}:${z(p.ss)}${sign}${z(Math.floor(a / 60))}:${z(a % 60)}`;
}
const when = (date) => ({ dateTime: toParisIso(date), timeZone: TZ });

const RUE = "rue|avenue|av\\.?|boulevard|bd|bld|place|passage|quai|cours|impasse|all[ée]e|square|villa|cit[ée]|chemin|route|faubourg|fbg|esplanade|sentier|ruelle";
const RE_ADRESSE = new RegExp(`\\b\\d{1,3}\\s*(?:bis|ter|quater)?[ ,]+(?:${RUE})\\s+[^()#—–]*?(?:\\b\\d{5}\\b[^()#—–]*)?(?=\\s*(?:[()#—–]|$))`, "i");
const RE_AG = /^AG(?![A-Za-zÀ-ÿ0-9])/i;

/** Lieux candidats pour un rdv sur site, du plus précis au plus approximatif : location, adresse du titre, arrondissement du titre. */
function candidates(ev) {
  const out = [];
  const loc = (ev.location || "").trim();
  if (loc) out.push(loc);
  const titre = ev.summary || "";
  const adr = titre.match(RE_ADRESSE);
  if (adr) out.push(adr[0].trim());
  const arr = titre.match(/\((\d{1,2})(?:e|er|ème)?\)/i) || titre.match(/#750(\d{2})\b/);
  if (arr) { const n = Number(arr[1]); if (n >= 1 && n <= 20) out.push("750" + String(n).padStart(2, "0") + " Paris"); }
  return out;
}

async function firstPlace(geo, adresses) {
  for (const a of adresses) {
    try { return await geo.locate(a); } catch (e) { if (!(e instanceof GeoError)) throw e; }
  }
  return null;
}

class Calendar {
  constructor({ auth, calendarId, agence }) {
    this.auth = auth; this.calendarId = calendarId || config.calendarId; this.agence = agence || null;
    this.base = API + encodeURIComponent(this.calendarId) + "/events";
  }

  /** Événements de [from, to[, développés (singleEvents), triés par début, toutes pages. */
  async list(from, to) {
    const items = [];
    let pageToken = "";
    do {
      const q = new URLSearchParams({
        timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: "true", orderBy: "startTime", timeZone: TZ, maxResults: "250"
      });
      if (pageToken) q.set("pageToken", pageToken);
      const page = await this.auth.request(this.base + "?" + q.toString());
      if (page && Array.isArray(page.items)) items.push(...page.items);
      pageToken = page && page.nextPageToken || "";
    } while (pageToken);
    return items;
  }

  /** `extendedProperties` (facultatif) : ex. { private: { agoaRdv: "<id de demande>" } }, marque des événements créés par l'application. */
  async insert({ summary, description, location, start, end, colorId, extendedProperties }) {
    const body = { summary, description, location, colorId, extendedProperties, start: when(start), end: when(end) };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    return this.auth.request(this.base, { method: "POST", body });
  }

  /** Un événement par son id ; null s'il n'existe plus (404 ou 410). */
  async get(id) {
    try { return await this.auth.request(this.base + "/" + encodeURIComponent(id)); }
    catch (e) { if (e && (e.status === 404 || e.status === 410)) return null; throw e; }
  }

  async patch(id, fields) {
    const body = Object.assign({}, fields);
    if (body.start instanceof Date) body.start = when(body.start);
    if (body.end instanceof Date) body.end = when(body.end);
    return this.auth.request(this.base + "/" + encodeURIComponent(id), { method: "PATCH", body });
  }

  /** Un événement déjà supprimé (404 ou 410) n'est pas une erreur. */
  async remove(id) {
    try { await this.auth.request(this.base + "/" + encodeURIComponent(id), { method: "DELETE" }); }
    catch (e) { if (e && (e.status === 404 || e.status === 410)) return; throw e; }
  }

  /** Événements → arrêts de tournée. Annulés et refusés ignorés ; journée entière → allday ; « AG… » → ag ; sinon la couleur décide. */
  async toStops(events, geo) {
    const stops = [];
    for (const ev of events) {
      if (ev.status === "cancelled") continue;
      if ((ev.attendees || []).some((a) => a.self && a.responseStatus === "declined")) continue;
      const title = ev.summary || "";
      const colorId = ev.colorId || "";
      const base = { id: ev.id, colorId, title };
      if (ev.start && ev.start.date && !ev.start.dateTime) {
        stops.push({ ...base, start: new Date(ev.start.date + "T00:00:00Z"), end: new Date((ev.end && ev.end.date || ev.start.date) + "T00:00:00Z"), kind: "allday", place: null });
        continue;
      }
      if (!ev.start || !ev.start.dateTime) continue;
      const start = new Date(ev.start.dateTime), end = new Date(ev.end && ev.end.dateTime || ev.start.dateTime);
      if (RE_AG.test(title)) {
        const loc = (ev.location || "").trim();
        stops.push({ ...base, start, end, kind: "ag", place: loc ? await firstPlace(geo, [loc]) : null });
      } else if (kindFromColor(colorId) === "visio") {
        stops.push({ ...base, start, end, kind: "visio", place: this.agence });
      } else {
        const place = await firstPlace(geo, candidates(ev));
        stops.push({ ...base, start, end, kind: place ? "site" : "block", place });
      }
    }
    return stops;
  }
}

/** « CODE — objet (arr.) » : arrondissement à 2 chiffres pour Paris 750NN, sinon le code postal, sinon rien. */
function summaryFor(r) {
  const objet = r.objet || "visite";
  const adr = r.adresse || "";
  const paris = adr.match(/\b750(\d{2})\b/);
  const cp = paris ? paris[1] : (adr.match(/\b(\d{5})\b/) || [])[1];
  return `${r.code} — ${objet}` + (cp ? ` (${cp})` : "");
}

/** Description de l'événement : lignes en français, les lignes vides sont omises. */
function descriptionFor(r) {
  const gest = [r.gestionnaire, r.telGest, r.emailGest].filter(Boolean).join(" — ");
  return [
    r.adresse && "Adresse : " + r.adresse,
    r.contacts && "Contacts sur place : " + r.contacts,
    r.codePorte && "Code porte : " + r.codePorte,
    gest && "Gestionnaire : " + gest,
    r.lienMail && "Lien du mail : " + r.lienMail
  ].filter(Boolean).join("\n");
}

module.exports = { Calendar, summaryFor, descriptionFor, toParisIso };
