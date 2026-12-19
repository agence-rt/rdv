"use strict";
/* Carte de la tournée (Leaflet, fond OpenStreetMap) et lien Google Maps. Tracé vert : tournée existante ; rouge : ajout proposé. */
(function (root) {
  const VERT = "#2B7A4B", ROUGE = "#B3261E";
  const MAX_ETAPES = 9;   // limite de Google Maps pour les étapes d'un lien

  const isPoint = (s) => s && s.place && typeof s.place.lat === "number" && typeof s.place.lon === "number";

  const waypointStops = (stops) => (stops || []).filter((s) => (s.kind === "site" || s.kind === "ag") && isPoint(s));
  /** Nombre d'arrêts de la tournée au-delà de la limite de Google Maps (0 si rien n'est tronqué). */
  const truncated = (stops) => Math.max(0, waypointStops(stops).length - MAX_ETAPES);
  /** Contenu d'infobulle : nœud texte (Leaflet interprète une chaîne comme du HTML ; les titres viennent des invitations de l'agenda). */
  function tipNode(text) { const d = root.document.createElement("span"); d.textContent = String(text == null ? "" : text); return d; }

  /** Lien d'itinéraire vélo Google Maps : agence → arrêts sur site ou en AG (9 au plus) → agence. */
  function mapsUrl(agenceAdresse, stops) {
    const wps = waypointStops(stops).slice(0, MAX_ETAPES)
      .map((s) => encodeURIComponent(s.place.lat + "," + s.place.lon));
    const a = encodeURIComponent(agenceAdresse || "");
    return "https://www.google.com/maps/dir/?api=1&origin=" + a + "&destination=" + a + (wps.length ? "&waypoints=" + wps.join("%7C") : "") + "&travelmode=bicycling";
  }

  function create(el) {
    const L = root.L;
    const map = L.map(el, { zoomControl: true }).setView([48.8566, 2.3522], 12);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(map);
    map._agoaLayer = L.layerGroup().addTo(map);
    return map;
  }

  const pin = (L, lat, lon, html, cls) => L.marker([lat, lon], { icon: L.divIcon({ className: "", html: `<div class="${cls}">${html}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] }), keyboard: false });

  /** Dessine une journée : tracé vert, tracé rouge éventuel, arrêts numérotés, agence (carré), nouveau rdv (+). */
  function drawDay(map, { stops, polylineVerte, polylineRouge, agence, nouveau }) {
    const L = root.L, g = map._agoaLayer;
    g.clearLayers();
    const bounds = [];
    const add = (layer, pts) => { layer.addTo(g); (pts || []).forEach((p) => bounds.push(p)); };
    if (polylineVerte && polylineVerte.length) add(L.polyline(polylineVerte, { color: VERT, weight: 4, opacity: 0.9 }), polylineVerte);
    if (polylineRouge && polylineRouge.length) add(L.polyline(polylineRouge, { color: ROUGE, weight: 5, opacity: 0.95, dashArray: "8 6" }), polylineRouge);
    let n = 0;
    for (const s of [...(stops || [])].sort((a, b) => a.start - b.start)) {
      if ((s.kind !== "site" && s.kind !== "ag") || !isPoint(s)) continue;
      n++;
      add(pin(L, s.place.lat, s.place.lon, String(n), "pin pin-n").bindTooltip(tipNode(s.title || s.place.label || "")), [[s.place.lat, s.place.lon]]);
    }
    const a = agence || (polylineVerte && polylineVerte[0] ? { lat: polylineVerte[0][0], lon: polylineVerte[0][1] } : null);
    if (a) add(pin(L, a.lat, a.lon, "A", "pin pin-agence").bindTooltip(tipNode("Agence")), [[a.lat, a.lon]]);
    if (nouveau && typeof nouveau.lat === "number") add(pin(L, nouveau.lat, nouveau.lon, "+", "pin pin-new").bindTooltip(tipNode("Rdv proposé")), [[nouveau.lat, nouveau.lon]]);
    refresh(map);
    if (bounds.length) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 16 });
  }

  /** À appeler quand le conteneur vient d'être affiché. */
  function refresh(map) { map.invalidateSize(); }

  const api = { create, drawDay, refresh, mapsUrl, truncated, tipNode, VERT, ROUGE };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.AgoaMap = api;
})(typeof window !== "undefined" ? window : globalThis);
