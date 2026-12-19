"use strict";
/* Planificateur de créneaux de AGOA RDV : fonction pure, sans réseau ni fichier.
   Les temps de trajet sont fournis par une TravelFn injectée (minutes de vélo, marge non comprise).

   Principe : pour chaque demi-journée utilisable jusqu'à la date limite, on essaie d'insérer le lieu demandé x
   entre deux points consécutifs de la tournée du jour [agence, arrêts du jour…, agence], au plus tôt.
   La marge (rules.bike.marginMin, défaut MARGE_MIN = 5 min) s'ajoute à chaque trajet non nul (même lieu : ni trajet ni marge).
   Les arrêts « block » et les AG sans lieu occupent du temps mais ne sont pas des points de la tournée.
   Les heures de début sont arrondies au quart d'heure supérieur (les décalages de Paris sont des heures pleines :
   arrondir l'instant UTC revient à arrondir l'heure murale).

   Contrat de `refine` (seconde passe, temps Google) :
     refine(pairs: Array<[Place, Place]>) => Promise<{ travel: TravelFn, source: "google" | "estime" }>
   Les candidats classés sont affinés par lots de 5 (1 par demi-journée) : pour chaque lot, le planificateur passe
   toutes les paires (p, x), (x, n), (p, n) (AG : agence↔x et dernier arrêt→x) ; l'appelant calcule ces temps
   (travel.matrix) et renvoie une TravelFn qui les sert. Les candidats sont réévalués (heures, retour, chevauchements,
   délai), puis on passe au lot suivant tant qu'il manque des créneaux (3 lots, jusqu'à 10 si aucun ne tient).
   `source` est porté par chaque créneau : « estime » si refine échoue ou si un de ses trajets a dû être estimé.
   Sans refine : « estime ».
   Modèle des arrêts sans lieu (block, AG sans lieu) : Rémi reste au point précédent de la tournée et en repart
   ensuite ; trajets aller et retour du rdv ne doivent pas les chevaucher. Un block couleur « sur site » (adresse
   illisible) compte quand même dans la limite de 3 rdv par demi-journée. */
const { deadline, searchEnd, halfDays, isWorkday, kindFromColor, parisDate, parisParts, addDays } = require("./rules");
const config = require("./config");
const { MARGE_MIN } = require("./travel");

const MIN = 60000;
const QUART = 15 * MIN;
const SHORTLIST = 5;
const EXTENSION_JOURS = 14;
const RETOUR_APRES_FIN_MIN = 30;   // retour à l'agence au plus tard 30 min après la fin de la demi-journée

const pad = (x) => String(x).padStart(2, "0");
/** Jour « YYYY-MM-DD » à Paris. */
const dayKey = (date) => { const p = parisParts(date); return `${p.y}-${pad(p.m)}-${pad(p.d)}`; };
const ceilQuarter = (t) => Math.ceil(t / QUART) * QUART;
const overlaps = (s, e, stop) => s < stop.end.getTime() && e > stop.start.getTime();
/** Temps de trajet + marge (pas de marge sans déplacement). */
const legMin = (min, marge = MARGE_MIN) => (min > 0 ? min + marge : 0);
/** Arrêt qui est un point de la tournée (lieu connu). */
const isTourPoint = (s) => (s.kind === "site" || s.kind === "visio" || s.kind === "ag") && !!s.place;

/** Détour ajouté par x entre prev et next : trajet(prev, x) + trajet(x, next) − trajet(prev, next), en minutes entières. */
async function detour(prev, next, x, travel) {
  const [a, b, c] = await Promise.all([travel(prev, x), travel(x, next), travel(prev, next)]);
  return Math.round(a + b - c);
}

/** TravelFn mémorisée le temps d'un calcul (une demande de trajet par paire de lieux). */
function memo(travel) {
  const cache = new Map();
  const key = (p) => p.lat + "," + p.lon;
  return (a, b) => {
    const k = key(a) + ">" + key(b);
    if (!cache.has(k)) cache.set(k, Promise.resolve(travel(a, b)));
    return cache.get(k);
  };
}

/** Jours couverts par les arrêts « allday » (dates calendaires, fin exclusive), quel que soit le jour de rangement. */
function blockedDays(stopsByDay) {
  const out = new Set();
  for (const stops of stopsByDay.values()) {
    for (const s of stops) {
      if (s.kind !== "allday") continue;
      const from = Date.UTC(...ymd(s.start)), to = Math.max(Date.UTC(...ymd(s.end)), from + 86400000);
      for (let t = from; t < to; t += 86400000) out.add(new Date(t).toISOString().slice(0, 10));
    }
  }
  return out;
}
const ymd = (d) => [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];

/** Points de la tournée d'une demi-journée : agence (départ à h.start), arrêts-lieux du jour triés, agence (retour). */
function tourFor(dayStops, h, agence) {
  const pts = dayStops.filter(isTourPoint).sort((a, b) => a.start - b.start)
    .map((s) => ({ place: s.place, start: s.start.getTime(), end: s.end.getTime() }));
  const retour = h.end.getTime() + RETOUR_APRES_FIN_MIN * MIN;
  return [{ place: agence, start: h.start.getTime(), end: h.start.getTime() }, ...pts, { place: agence, start: retour, end: retour }];
}

/** Évalue l'insertion de x entre tour[i] et tour[i+1]. Renvoie { start, end, detourMin } ou null si impossible.
    Modèle des arrêts sans lieu (block, AG sans lieu) : Rémi est au point précédent de la tournée pendant ce temps
    et en repart ensuite. Le rdv, trajet aller et trajet retour compris, ne doit donc pas les chevaucher ;
    s'il les chevauche, le départ est repoussé après l'arrêt (début = fin de l'arrêt + trajet aller, au quart d'heure). */
async function evaluate(ctx, travel) {
  const { h, tour, i, x, dureeMin, earliest, dayStops, marge } = ctx;
  const p = tour[i], n = tour[i + 1];
  const [tpx, txn, tpn] = await Promise.all([travel(p.place, x), travel(x, n.place), travel(p.place, n.place)]);
  const aller = legMin(tpx, marge) * MIN, retour = legMin(txn, marge) * MIN, duree = dureeMin * MIN;
  const libres = dayStops.filter((s) => !isTourPoint(s) && s.kind !== "allday");
  let start = ceilQuarter(Math.max(p.end + aller, h.start.getTime(), earliest));
  for (let guard = 0; guard < 50; guard++) {
    const gene = libres.find((s) => overlaps(start - aller, start + duree + retour, s));
    if (!gene) break;
    start = ceilQuarter(gene.end.getTime() + aller);
  }
  const end = start + duree;
  if (end > h.end.getTime()) return null;
  if (end + retour > n.start) return null;
  if (libres.some((s) => overlaps(start - aller, end + retour, s))) return null;
  if (dayStops.some((s) => isTourPoint(s) && overlaps(start, end, s))) return null;
  return { start, end, detourMin: Math.round(tpx + txn - tpn) };
}

/** Dernier arrêt-lieu du jour terminé au plus tard à `t` (point de départ vers l'AG), ou null. */
function lastTourStopBefore(dayStops, t) {
  let best = null;
  for (const s of dayStops) if (isTourPoint(s) && s.end.getTime() <= t && (!best || s.end > best.end)) best = s;
  return best;
}

/** Évalue une AG : un seul candidat en soirée, à 18:00 ou au premier quart d'heure qui laisse le trajet depuis
    le dernier arrêt de l'après-midi ; refusée si un arrêt commence après 18:00 ou chevauche l'AG. */
async function evaluateAg(ctx, travel) {
  const { h, x, dureeMin, earliest, dayStops } = ctx;
  const h0 = h.start.getTime();
  let start = h0;
  const prev = lastTourStopBefore(dayStops, h0);
  if (prev) start = ceilQuarter(Math.max(start, prev.end.getTime() + legMin(await travel(prev.place, x), ctx.marge) * MIN));
  const end = start + dureeMin * MIN;
  if (start < earliest || end > h.end.getTime()) return null;
  if (dayStops.some((s) => s.kind !== "allday" && (s.start.getTime() >= h0 || overlaps(start, end, s)))) return null;
  const [aller, retour] = await Promise.all([travel(ctx.agence, x), travel(x, ctx.agence)]);
  return { start, end, detourMin: Math.round(aller + retour) };
}

/** Paires de lieux nécessaires pour réévaluer un candidat. */
function pairsOf(ctx) {
  if (ctx.ag) {
    const prev = lastTourStopBefore(ctx.dayStops, ctx.h.start.getTime());
    return [[ctx.agence, ctx.x], [ctx.x, ctx.agence], ...(prev ? [[prev.place, ctx.x]] : [])];
  }
  const p = ctx.tour[ctx.i].place, n = ctx.tour[ctx.i + 1].place;
  return [[p, ctx.x], [ctx.x, n], [p, n]];
}

/** Arrêt qui compte comme rdv dans la demi-journée : site, visio, ou événement minuté couleur « sur site »
    devenu « block » faute d'adresse lisible (il reste un rdv ; pour la tournée, il ne fait que bloquer du temps). */
const isRdv = (s) => s.kind === "site" || s.kind === "visio" || (s.kind === "block" && kindFromColor(s.colorId || "") === "site");

/** Candidats d'une demi-journée (un par position d'insertion valide). */
async function candidatesInHalf({ h, dayStops, x, agence, format, dureeMin, earliest, maxPerHalf, travel, marge }) {
  const hs = h.start.getTime(), he = h.end.getTime();
  const rdvs = dayStops.filter((s) => isRdv(s) && overlaps(hs, he, s));
  if (rdvs.length >= maxPerHalf) return [];
  const base = { h, dayStops, x, agence, dureeMin, earliest, marge, nb: rdvs.length + 1 };
  if (format === "ag") {
    const tour = tourFor(dayStops, h, agence);
    const ctx = Object.assign({ ag: true, tour, i: tour.length - 2 }, base);
    const r = await evaluateAg(ctx, travel);
    return r ? [{ ctx, ...r }] : [];
  }
  const tour = tourFor(dayStops, h, agence);
  const out = [];
  for (let i = 0; i < tour.length - 1; i++) {
    const ctx = Object.assign({ tour, i }, base);
    const r = await evaluate(ctx, travel);
    if (r) out.push({ ctx, ...r });
  }
  return out;
}

/** Tous les candidats jour par jour, de `earliest` à la fin du jour `last`.
    `limit` : fin au plus tard (ou null) ; `after` : fin strictement après (recherche hors délai, ou null). */
async function search({ request, x, agence, stopsByDay, blocked, travel, earliest, last, limit, after, maxPerHalf, dureeMin, rules, marge }) {
  const out = [];
  const p0 = parisParts(new Date(earliest)), lastKey = dayKey(last);
  for (let k = 0; ; k++) {
    const day = parisDate(p0.y, p0.m, p0.d + k, 12, 0);
    const key = dayKey(day);
    if (key > lastKey) break;
    if (!isWorkday(day) || blocked.has(key)) continue;
    const dayStops = stopsByDay.get(key) || [];
    for (const h of halfDays(day, request.format, request.urgence, rules)) {
      const cands = await candidatesInHalf({ h, dayStops, x, agence, format: request.format, dureeMin, earliest, maxPerHalf, travel, marge });
      for (const c of cands) if ((limit == null || c.end <= limit) && (after == null || c.end > after)) out.push(c);
    }
  }
  return out;
}

/** Classement : dernier recours à la fin, détour croissant, demi-journée déjà entamée, date la plus proche. */
function rank(cands) {
  return cands.slice().sort((a, b) =>
    (!!a.ctx.h.dernierRecours - !!b.ctx.h.dernierRecours) || (a.detourMin - b.detourMin) ||
    ((a.ctx.nb > 1 ? 0 : 1) - (b.ctx.nb > 1 ? 0 : 1)) || (a.start - b.start));
}

/** Au plus un candidat par demi-journée, dans l'ordre du classement. */
function onePerHalf(sorted, max) {
  const seen = new Set(), out = [];
  for (const c of sorted) {
    const k = dayKey(c.ctx.h.start) + "/" + c.ctx.h.half;
    if (seen.has(k)) continue;
    seen.add(k); out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

/** Seconde passe sur un lot : temps Google, nouvelles vérifications. Chaque candidat porte sa `source` :
    « estime » si refine a échoué, ou si un de ses trajets n'a pu être servi (repli sur l'estimation). */
async function refineBatch(batch, refine, estimate) {
  const asIs = () => batch.map((c) => ({ ...c, source: "estime" }));
  if (!refine || !batch.length) return asIs();
  let res;
  try { res = await refine(batch.flatMap((c) => pairsOf(c.ctx))); }
  catch { return asIs(); }
  if (!res || typeof res.travel !== "function") return asIs();
  const t = memo(res.travel);
  const src = res.source === "google" ? "google" : "estime";
  const out = [];
  for (const c of batch) {
    let repli = false;
    const tc = async (a, b) => { try { return await t(a, b); } catch { repli = true; return estimate(a, b); } };
    const r = await (c.ctx.ag ? evaluateAg(c.ctx, tc) : evaluate(c.ctx, tc));
    if (r) out.push({ ctx: c.ctx, ...r, source: repli ? "estime" : src });
  }
  return out;
}

const halfOf = (c) => dayKey(c.ctx.h.start) + "/" + c.ctx.h.half;

/** Choix final : lots de 5 candidats (1 par demi-journée) affinés tour à tour jusqu'à obtenir `count` demi-journées
    valides (3 lots au plus ; jusqu'à 10 tant qu'aucun ne tient). La fenêtre (délai ou hors délai) est revérifiée après
    affinage, car les temps Google peuvent repousser un créneau. */
async function pick(cands, { refine, estimate, count, inWindow }) {
  const ranked = rank(cands);
  if (!refine) return onePerHalf(ranked, count).map((c) => ({ ...c, source: "estime" }));
  const tried = new Set(), accepted = [], halves = new Set();
  for (let lot = 0; lot < 10 && (accepted.length < count && (lot < 3 || !accepted.length)); lot++) {
    const batch = [], inBatch = new Set();
    for (const c of ranked) {
      if (batch.length >= SHORTLIST) break;
      const k = halfOf(c);
      if (tried.has(c) || halves.has(k) || inBatch.has(k)) continue;
      batch.push(c); inBatch.add(k); tried.add(c);
    }
    if (!batch.length) break;
    for (const r of await refineBatch(batch, refine, estimate)) {
      if (!inWindow(r) || halves.has(halfOf(r))) continue;
      accepted.push(r); halves.add(halfOf(r));
    }
  }
  return onePerHalf(rank(accepted), count);
}

function toSlot(c, dl) {
  const slot = {
    start: new Date(c.start), end: new Date(c.end), dayKey: dayKey(c.ctx.h.start), half: c.ctx.h.half,
    insertAt: c.ctx.i + 1, detourMin: c.detourMin, nbDansDemiJournee: c.ctx.nb,
    horsDelai: !!(dl && c.end > dl.getTime()), source: c.source
  };
  if (c.ctx.h.dernierRecours) slot.dernierRecours = true;
  return slot;
}

/** Délai en toutes lettres : « 48 h », « 1 semaine », « 2 semaines », « 10 jours ». */
function delayWording(urgence, rules) {
  const d = rules.delays && rules.delays[urgence];
  if (!d) return null;
  if (d.hours) return `${d.hours} h`;
  if (d.days % 7 === 0) { const w = d.days / 7; return `${w} semaine${w > 1 ? "s" : ""}`; }
  return `${d.days} jours`;
}

/**
 * Propose des créneaux pour une demande de rdv, sans jamais déplacer un rdv existant.
 * @param {object} o
 * @param {Request} o.request  format, urgence, duree (min), dateDemande (défaut : now)
 * @param {Place} o.place      lieu du rdv (ignoré en visio : la visio se fait depuis l'agence)
 * @param {Map<string, Stop[]>} o.stopsByDay  arrêts rangés par jour « YYYY-MM-DD » (Paris)
 * @param {TravelFn} o.travel  temps estimés (minutes, marge non comprise)
 * @param {Date} o.now         instant présent ; au plus tôt now + 2 h, arrondi au quart d'heure
 * @param {Place} o.agence     départ et retour de la tournée
 * @param {object} [o.rules]   config.rules
 * @param {number} [o.count=3] nombre de créneaux renvoyés
 * @param {(pairs: Array<[Place, Place]>) => Promise<{travel: TravelFn, source: string}>} [o.refine]  temps Google
 * @returns {Promise<{slots: Slot[], horsDelai: boolean, message: string|null}>}
 *   horsDelai : vrai si les créneaux viennent de la recherche au-delà de la date limite (message alors renseigné).
 */
async function proposeSlots({ request, place, stopsByDay = new Map(), travel, now, agence, rules = config.rules, count = 3, refine }) {
  const dateDemande = request.dateDemande || now;
  const dl = deadline(request.urgence, dateDemande, rules);
  const end = searchEnd(request.urgence, dateDemande, rules);
  const marge = rules.bike && Number.isFinite(rules.bike.marginMin) ? rules.bike.marginMin : MARGE_MIN;
  const x = request.format === "visio" ? agence : place;
  const dureeMin = request.duree || (request.format === "ag" ? rules.agMinutes : rules.defaultDuration);
  const common = {
    request, x, agence, stopsByDay, blocked: blockedDays(stopsByDay), travel: memo(travel),
    earliest: ceilQuarter(now.getTime() + 2 * 60 * MIN), maxPerHalf: rules.maxPerHalfDay || 3, dureeMin, rules, marge
  };

  const choose = async (cands, inWindow) =>
    (await pick(cands, { refine, estimate: common.travel, count, inWindow })).map((c) => toSlot(c, dl));

  // dans le délai ; au-delà seulement si aucun candidat n'y tient (après affinage éventuel)
  const limit = dl ? dl.getTime() : null;
  const inside = await search({ ...common, last: end, limit, after: null });
  if (inside.length) {
    const slots = await choose(inside, (c) => limit == null || c.end <= limit);
    if (slots.length) return { slots, horsDelai: false, message: null };
  }
  if (!dl) return { slots: [], horsDelai: false, message: `Aucun créneau compatible dans les ${rules.nonUrgentSearchDays} jours — à arbitrer avec Rémi` };

  const message = `Aucun créneau compatible sous ${delayWording(request.urgence, rules)} — à arbitrer avec Rémi`;
  const beyond = await search({ ...common, last: addDays(end, EXTENSION_JOURS), limit: null, after: limit });
  const slots = beyond.length ? await choose(beyond, (c) => c.end > limit) : [];
  return { slots, horsDelai: slots.length > 0, message };
}

module.exports = { proposeSlots, detour, dayKey, isTourPoint };
