"use strict";
/* Temps de trajet à vélo : estimation (haversine), Google Routes (matrice et tracé), cache, repli.
   La marge par trajet (MARGE_MIN) est ajoutée par le planificateur, pas ici. */
const config = require("./config");

const BIKE = config.rules.bike;
const MARGE_MIN = BIKE.marginMin;
const CACHE_MS = config.rules.travelCacheDays * 86400000;
const MAX_MATRICE = 25;
const MATRIX_URL = "https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix";
const ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";

const rad = (d) => (d * Math.PI) / 180;

function haversineKm(a, b) {
  const R = 6371;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/* vol d'oiseau × coefficient, à vitesse vélo, minute supérieure */
function estimateMin(a, b) {
  const km = haversineKm(a, b) * BIKE.coefficient;
  if (km === 0) return 0;
  return Math.ceil((km / BIKE.kmh) * 60 - 1e-9);
}

const r5 = (x) => x.toFixed(5);
const pairKey = (a, b) => r5(a.lat) + "," + r5(a.lon) + ">" + r5(b.lat) + "," + r5(b.lon);
const samePoint = (a, b) => r5(a.lat) === r5(b.lat) && r5(a.lon) === r5(b.lon);
const loc = (p) => ({ location: { latLng: { latitude: p.lat, longitude: p.lon } } });
const waypoint = (p) => ({ waypoint: loc(p) });   /* matrice : { waypoint } ; computeRoutes : waypoint direct */
const seconds = (s) => (typeof s === "string" ? parseFloat(s) : Number(s));

/* décodage d'une polyline encodée Google (précision 1e5) → [[lat, lon], …] */
function decodePolyline(str) {
  const pts = [];
  let i = 0, lat = 0, lon = 0;
  const lire = () => {
    let r = 0, shift = 0, b;
    do { b = str.charCodeAt(i++) - 63; r |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < str.length) {
    lat += lire(); lon += lire();
    pts.push([lat / 1e5, lon / 1e5]);
  }
  return pts;
}

class Travel {
  constructor({ apiKey, fetchImpl, cache, now } = {}) {
    this.apiKey = apiKey || "";
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.cache = cache || new Map();
    this.now = now || (() => new Date());
  }

  _cached(a, b) {
    const e = this.cache.get(pairKey(a, b));
    if (e && typeof e.min === "number" && this.now().getTime() - e.t < CACHE_MS) return e.min;
    return null;
  }

  _store(a, b, min) { this.cache.set(pairKey(a, b), { min, t: this.now().getTime() }); }

  /* un appel computeRouteMatrix ; renvoie Map "o,d" → minutes pour les éléments valides ; lève sur erreur */
  async _call(origins, dests) {
    const res = await this.fetch(MATRIX_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": this.apiKey, "X-Goog-FieldMask": "originIndex,destinationIndex,duration,condition" },
      body: JSON.stringify({ origins: origins.map(waypoint), destinations: dests.map(waypoint), travelMode: "BICYCLE" })
    });
    if (!res.ok) throw new Error("Routes HTTP " + res.status);
    const data = await res.json();
    const out = new Map();
    for (const el of Array.isArray(data) ? data : []) {
      if (el.condition !== "ROUTE_EXISTS") continue;
      const s = seconds(el.duration);
      if (!Number.isFinite(s)) continue;
      out.set((el.originIndex || 0) + "," + (el.destinationIndex || 0), Math.ceil(s / 60));
    }
    return out;
  }

  async matrix(origins, dests) {
    const min = origins.map(() => dests.map(() => null));
    const manque = []; // [i, j]
    let estime = false;
    origins.forEach((a, i) => dests.forEach((b, j) => {
      if (samePoint(a, b)) { min[i][j] = 0; return; }
      const c = this._cached(a, b);
      if (c !== null) min[i][j] = c; else manque.push([i, j]);
    }));

    if (manque.length && this.apiKey) {
      for (let io = 0; io < origins.length; io += MAX_MATRICE) {
        for (let jd = 0; jd < dests.length; jd += MAX_MATRICE) {
          const pairs = manque.filter(([i, j]) => i >= io && i < io + MAX_MATRICE && j >= jd && j < jd + MAX_MATRICE);
          if (!pairs.length) continue;
          const oi = [...new Set(pairs.map((p) => p[0]))], dj = [...new Set(pairs.map((p) => p[1]))];
          try {
            const rep = await this._call(oi.map((i) => origins[i]), dj.map((j) => dests[j]));
            for (const [i, j] of pairs) {
              const v = rep.get(oi.indexOf(i) + "," + dj.indexOf(j));
              if (v === undefined) continue;
              min[i][j] = v;
              this._store(origins[i], dests[j], v);
            }
          } catch (_) { /* quota, réseau… : repli sur l'estimation ci-dessous */ }
        }
      }
    }
    for (const [i, j] of manque) {
      if (min[i][j] === null) { min[i][j] = estimateMin(origins[i], dests[j]); estime = true; }
    }
    return { min, source: estime ? "estime" : "google" };
  }

  /* fonction de trajet pour le planificateur : ne lève jamais */
  fn() {
    return async (a, b) => {
      try {
        if (samePoint(a, b)) return 0;
        const c = this._cached(a, b);
        if (c !== null) return c;
        if (!this.apiKey) return estimateMin(a, b);
        const rep = await this._call([a], [b]);
        const v = rep.get("0,0");
        if (v === undefined) return estimateMin(a, b);
        this._store(a, b, v);
        return v;
      } catch (_) {
        return estimateMin(a, b);
      }
    };
  }

  /* tracé à vélo par les points, dans l'ordre ; sinon segments droits */
  async route(points) {
    const droit = { polyline: points.map((p) => [p.lat, p.lon]), source: "estime" };
    if (!this.apiKey || points.length < 2) return droit;
    try {
      const res = await this.fetch(ROUTES_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": this.apiKey, "X-Goog-FieldMask": "routes.polyline.encodedPolyline,routes.duration" },
        body: JSON.stringify({
          origin: loc(points[0]),
          destination: loc(points[points.length - 1]),
          intermediates: points.slice(1, -1).map(loc),
          travelMode: "BICYCLE"
        })
      });
      if (!res.ok) throw new Error("Routes HTTP " + res.status);
      const data = await res.json();
      const enc = data && data.routes && data.routes[0] && data.routes[0].polyline && data.routes[0].polyline.encodedPolyline;
      if (!enc) throw new Error("tracé absent");
      return { polyline: decodePolyline(enc), source: "google" };
    } catch (_) {
      return droit;
    }
  }
}

module.exports = { Travel, estimateMin, decodePolyline, haversineKm, MARGE_MIN };
