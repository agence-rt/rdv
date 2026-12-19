"use strict";
/* Demandes de rdv (feuille RDV de Ragic) et lecture de la fiche Immeubles.
   Les champs de la feuille RDV sont retrouvés par leur LIBELLÉ exact (schéma Ragic) ; les écritures utilisent les identifiants de champs. */

const s = (v) => (v == null ? "" : String(v));
const norm = (v) => s(v).trim().toLowerCase();

function parseJson(v, repli) {
  const t = s(v).trim();
  if (!t) return repli;
  try { return JSON.parse(t); } catch (e) { return repli; }
}
const reviveSlot = (x) => ({ ...x, start: new Date(x.start), end: new Date(x.end) });
/** Libellé Ragic → code interne (libellé ou code accepté, sans casse ni espaces) ; valeur inconnue conservée telle quelle. */
function fromLabel(map, v) {
  const t = norm(v);
  for (const [code, label] of Object.entries(map)) if (t === norm(label) || t === code) return code;
  return s(v).trim();
}
const toLabel = (map, code) => map[code] || s(code);
const iso = (d) => (d instanceof Date ? d : new Date(d)).toISOString();

class Requests {
  constructor({ ragic, config }) {
    this.ragic = ragic; this.config = config;
    this.rdv = config.ragic.rdv; this.imm = config.ragic.immeubles;
    this.ids = null;   // libellé exact → identifiant de champ, rempli par resolve()
  }

  /** Lit le schéma de la feuille RDV : retourne les libellés manquants (recherche par libellé exact). */
  async resolve() {
    const fields = await this.ragic.schema(this.rdv.path);
    const byLabel = new Map(fields.map((f) => [f.fieldName, Number(f.fieldId)]));
    this.ids = {}; const manquants = [];
    const optional = this.rdv.optional || [];
    for (const [key, label] of Object.entries(this.rdv.fields)) {
      if (byLabel.has(label)) this.ids[key] = byLabel.get(label); else if (!optional.includes(key)) manquants.push(label);
    }
    return manquants;
  }

  async checkSchema() { return this.resolve(); }

  /** Fiche Immeubles par code (sans tenir compte de la casse ni des espaces) ; null si inconnue. */
  async immeuble(code) {
    const c = norm(code); if (!c) return null;
    const I = this.imm.ids;
    const recs = await this.ragic.list(this.imm.path, { where: [[I.code, "like", c]] });
    const r = recs.find((x) => norm(x[I.code]) === c);
    if (!r) return null;
    return {
      code: s(r[I.code]).trim(), adresse: [s(r[I.adresse]).trim(), s(r[I.codePostal]).trim()].filter(Boolean).join(" "),
      syndic: s(r[I.syndic]).trim(), gestionnaire: s(r[I.gestionnaire]).trim(), emailGest: s(r[I.emailGest]).trim(), telGest: s(r[I.telGest]).trim(),
      assistante: s(r[I.assistante]).trim(), emailAssist: s(r[I.emailAssist]).trim(), telAssist: s(r[I.telAssist]).trim(),
      codePorte: s(r[I.codePorte]).trim(), contactLoge: s(r[I.contactLoge]).trim(), contactCS: s(r[I.contactCS]).trim()
    };
  }

  /** Une demande par son identifiant Ragic ; null si absente. */
  async get(id) {
    if (!this.ids) await this.resolve();
    const r = await this.ragic.get(this.rdv.path, id);
    return r ? this.fromRecord(r) : null;
  }

  async list() {
    if (!this.ids) await this.resolve();
    const recs = await this.ragic.list(this.rdv.path);
    return recs.map((r) => this.fromRecord(r));
  }

  fromRecord(r) {
    const F = this.ids, L = this.config.labels, g = (k) => s(r[F[k]]);
    const retenu = parseJson(g("retenu"), null);
    return {
      id: String(r._ragicId), code: g("code"), adresse: g("adresse"), format: fromLabel(L.format, g("format")), urgence: fromLabel(L.urgence, g("urgence")),
      duree: Number(g("duree")) || this.config.rules.defaultDuration, dateDemande: new Date(g("dateDemande")),
      dateLimite: g("dateLimite").trim() ? new Date(g("dateLimite")) : null, objet: g("objet"),
      origine: fromLabel(L.origine, g("origine")), lienMail: g("lienMail"), threadId: g("threadId"), contacts: g("contacts"),
      gestionnaire: g("gestionnaire"), emailGest: g("emailGest"), telGest: g("telGest"), codePorte: g("codePorte"),
      statut: fromLabel(L.statut, g("statut")), creneaux: parseJson(g("creneaux"), []).map(reviveSlot), retenu: retenu ? reviveSlot(retenu) : null,
      events: parseJson(g("events"), {}), draftId: g("draftId"), nbMessagesAuBrouillon: Number(g("messagesAuBrouillon")) || 0,
      saisiPar: g("saisiPar"), notes: g("notes")
    };
  }

  toFields(r) {
    const F = this.ids, L = this.config.labels;
    const slotJson = (x) => ({ ...x, start: iso(x.start), end: iso(x.end) });
    const v = {
      code: r.code, adresse: r.adresse, format: toLabel(L.format, r.format), urgence: toLabel(L.urgence, r.urgence), duree: r.duree, dateDemande: iso(r.dateDemande),
      dateLimite: r.dateLimite ? iso(r.dateLimite) : "", objet: r.objet,
      origine: toLabel(L.origine, r.origine), lienMail: r.lienMail, threadId: r.threadId, contacts: r.contacts, gestionnaire: r.gestionnaire,
      emailGest: r.emailGest, telGest: r.telGest, codePorte: r.codePorte, statut: toLabel(L.statut, r.statut),
      creneaux: JSON.stringify((r.creneaux || []).map(slotJson)), retenu: r.retenu ? JSON.stringify(slotJson(r.retenu)) : "",
      events: JSON.stringify(r.events || {}), draftId: r.draftId, messagesAuBrouillon: r.nbMessagesAuBrouillon || 0, saisiPar: r.saisiPar, notes: r.notes
    };
    const out = {};
    for (const [k, val] of Object.entries(v)) if (F[k] != null) out[F[k]] = val == null ? "" : val;
    return out;
  }

  /** Crée la fiche (sans id) ou la modifie ; retourne la demande avec son id. */
  async save(r) {
    if (!this.ids) await this.resolve();
    const fields = this.toFields(r);
    if (r.id) { await this.ragic.update(this.rdv.path, r.id, fields); return { ...r }; }
    const rid = await this.ragic.create(this.rdv.path, fields);
    if (!rid) throw new Error("Ragic n'a pas renvoyé l'identifiant de la fiche créée.");
    return { ...r, id: String(rid) };
  }
}

module.exports = { Requests };
