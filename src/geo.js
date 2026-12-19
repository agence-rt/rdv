"use strict";
/* Géocodage par la Base Adresse Nationale (BAN). Aucun résultat douteux n'est accepté :
   un score inférieur à SCORE_MIN ou une réponse vide bloque la recherche de créneaux. */

const SCORE_MIN = 0.6;
const BAN_URL = "https://api-adresse.data.gouv.fr/search/";

class GeoError extends Error {
  constructor(code, message) { super(message); this.name = "GeoError"; this.code = code; }
}

/* clé de cache : sans espaces superflus ni casse */
function normalize(adresse) {
  return String(adresse || "").trim().toLowerCase().replace(/\s+/g, " ");
}

class Geo {
  constructor({ fetchImpl, cache } = {}) {
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.cache = cache || new Map();
  }

  async locate(adresse) {
    const cle = normalize(adresse);
    if (!cle) throw new GeoError("not_found", "Adresse non reconnue : corrigez-la");
    const connu = this.cache.get(cle);
    if (connu) return connu;

    let data;
    try {
      const res = await this.fetch(BAN_URL + "?q=" + encodeURIComponent(String(adresse).trim()) + "&limit=1");
      if (!res.ok) throw new Error("HTTP " + res.status);
      data = await res.json();
    } catch (e) {
      throw new GeoError("network", "Géocodage indisponible : " + (e.message || e));
    }
    const f = data && Array.isArray(data.features) ? data.features[0] : null;
    const score = f && f.properties ? Number(f.properties.score) : 0;
    const coords = f && f.geometry ? f.geometry.coordinates : null;
    if (!f || !Array.isArray(coords) || !(score >= SCORE_MIN)) throw new GeoError("not_found", "Adresse non reconnue : corrigez-la");

    const place = { label: f.properties.label || String(adresse).trim(), lat: coords[1], lon: coords[0], score };
    this.cache.set(cle, place);
    return place;
  }
}

module.exports = { Geo, GeoError, normalize, SCORE_MIN };
