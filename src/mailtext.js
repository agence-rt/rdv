"use strict";
/* Texte du mail de proposition de créneaux (français, fuseau Europe/Paris). Modèle modifiable dans les Réglages. */
const TZ = "Europe/Paris";

const DEFAULT_TEMPLATE = [
  "Bonjour,",
  "",
  "Nous vous proposons {{format}} pour l'immeuble situé au {{adresse}}, sur l'un des créneaux suivants :",
  "{{creneaux}}",
  "",
  "Merci de nous indiquer le créneau qui vous convient.",
  "",
  "Bien cordialement,",
  "Agence Rémi Thollet Architecte"
].join("\n");

const FORMATS = { site: "une visite sur place", visio: "une visioconférence", ag: "notre présence à l'assemblée générale" };

const dayFmt = new Intl.DateTimeFormat("fr-FR", { timeZone: TZ, weekday: "long", day: "numeric", month: "long" });
const hmFmt = new Intl.DateTimeFormat("fr-FR", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const hm = (d) => { const p = Object.fromEntries(hmFmt.formatToParts(d).map((x) => [x.type, x.value])); return `${p.hour} h ${p.minute}`; };

/** « mardi 22 décembre, 10 h 00 – 11 h 00 » */
function slotLine(s) { return `${dayFmt.format(s.start)}, ${hm(s.start)} – ${hm(s.end)}`; }

/** { subject, body } pour la demande r et les créneaux proposés. `template` : marqueurs {{creneaux}}, {{adresse}}, {{code}}, {{format}}. */
function proposalText(r, slots, template) {
  const vals = {
    creneaux: (slots || []).map((s) => "– " + slotLine(s)).join("\n"),
    adresse: r.adresse || "", code: r.code || "", format: FORMATS[r.format] || FORMATS.site
  };
  const body = String(template || DEFAULT_TEMPLATE).replace(/\{\{(creneaux|adresse|code|format)\}\}/g, (_m, k) => vals[k]);
  return { subject: `Rendez-vous — ${r.code} — ${r.adresse}`, body };
}

module.exports = { proposalText, slotLine, DEFAULT_TEMPLATE };
