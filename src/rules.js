"use strict";
/* Règles de planification de AGOA RDV : dates limites, demi-journées ouvrées, couleurs Google Agenda.
   Fonctions pures. Les heures s'entendent à Paris (Europe/Paris, changements d'heure compris), sans dépendance externe. */
const { rules, colors, timeZone } = require("./config");

const fmt = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** Composantes de l'heure murale de Paris pour un instant. */
function parisParts(date) {
  const p = {}; for (const x of fmt.formatToParts(date)) p[x.type] = Number(x.value);
  return { y: p.year, m: p.month, d: p.day, hh: p.hour, mm: p.minute, ss: p.second };
}

/** Instant correspondant à y-m-d hh:mm à Paris (les débordements de jour ou de mois sont normalisés). */
function parisDate(y, m, d, hh = 0, mm = 0) {
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let t = wall;
  for (let i = 0; i < 2; i++) {   // deux passes : le décalage dépend de l'instant lui-même
    const p = parisParts(new Date(t));
    t = wall - (Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - t);
  }
  return new Date(t);
}

/** Ajoute des jours calendaires en gardant la même heure murale à Paris. */
function addDays(date, n) {
  const p = parisParts(date);
  return new Date(parisDate(p.y, p.m, p.d + n, p.hh, p.mm).getTime() + p.ss * 1000);
}

/** Jour de la semaine à Paris (0 = dimanche). */
const weekday = (date) => { const p = parisParts(date); return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay(); };
const isWorkday = (day) => rules.workdays.includes(weekday(day));

/** Date limite de réponse selon l'urgence (null pour non_urgent). `R` : règles (réglages fusionnés), défaut config.rules. */
function deadline(urgence, dateDemande, R = rules) {
  const delays = (R && R.delays) || rules.delays;
  if (!Object.prototype.hasOwnProperty.call(rules.delays, urgence)) throw new Error("Urgence inconnue : " + urgence);
  const d = Object.prototype.hasOwnProperty.call(delays, urgence) ? delays[urgence] : rules.delays[urgence];
  if (!d) return null;
  return d.hours ? new Date(dateDemande.getTime() + d.hours * 3600 * 1000) : addDays(dateDemande, d.days);
}

/** Fin de la recherche de créneaux : date limite, ou dateDemande + 42 jours pour non_urgent. */
const searchEnd = (urgence, dateDemande, R = rules) => deadline(urgence, dateDemande, R) || addDays(dateDemande, (R && R.nonUrgentSearchDays) || rules.nonUrgentSearchDays);

/** Demi-journées utilisables pour un jour et un format. `dernierRecours` : à n'utiliser qu'après tout autre créneau. */
function halfDays(day, format, urgence, R = rules) {
  R = R || rules;
  if (!isWorkday(day)) return [];
  const { y, m, d } = parisParts(day);
  const make = (half, span, extra) => {
    const [sh, sm] = span.start.split(":").map(Number), [eh, em] = span.end.split(":").map(Number);
    return Object.assign({ half, start: parisDate(y, m, d, sh, sm), end: parisDate(y, m, d, eh, em) }, extra);
  };
  const am = R.am || rules.am, pm = R.pm || rules.pm, soir = R.soir || rules.soir;
  if (format === "ag") return [make("soir", soir)];
  if (format === "visio") return [make("am", am), make("pm", pm)];
  const wd = weekday(day);
  if (wd === 1) return urgence === "critique" ? [make("am", am, { dernierRecours: true })] : [];
  if (wd === 5) return [make("am", am)];
  return [make("am", am), make("pm", pm)];
}

/** colorId Google Agenda selon le format (site/visio) et l'état (confirmé ou non). */
function colorFor(format, confirmed) {
  if (format === "visio") return confirmed ? colors.visioConfirmee : colors.visioAConfirmer;
  return confirmed ? colors.siteConfirme : colors.siteAConfirmer;
}

/** À la lecture : « 3 » et « 1 » sont des visios ; vide, « 7 », « 9 » (et le reste) valent sur site. */
const kindFromColor = (colorId) => (colorId === colors.visioConfirmee || colorId === colors.visioAConfirmer ? "visio" : "site");

module.exports = { deadline, searchEnd, halfDays, isWorkday, colorFor, kindFromColor, parisDate, parisParts, addDays };
