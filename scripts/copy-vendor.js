"use strict";
/* Copie Leaflet et les polices (@fontsource) dans renderer/vendor/ : l'interface ne charge rien depuis Internet.
   Lancé par « npm install » (postinstall), avant « npm start » et avant « npm run dist ». */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const out = path.join(root, "renderer", "vendor");
const nm = (p) => path.join(root, "node_modules", p);

function copy(from, to) {
  if (!fs.existsSync(from)) throw new Error("Fichier introuvable : " + from + " (lancez npm install)");
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

for (const f of ["leaflet.js", "leaflet.css"]) copy(nm("leaflet/dist/" + f), path.join(out, f));
for (const f of fs.readdirSync(nm("leaflet/dist/images"))) copy(nm("leaflet/dist/images/" + f), path.join(out, "images", f));
for (const f of ["400", "600", "700"]) copy(nm(`@fontsource/barlow-condensed/files/barlow-condensed-latin-${f}-normal.woff2`), path.join(out, "fonts", `barlow-condensed-${f}.woff2`));
for (const f of ["400", "600"]) copy(nm(`@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-${f}-normal.woff2`), path.join(out, "fonts", `ibm-plex-sans-${f}.woff2`));
console.log("renderer/vendor : Leaflet et polices copiés.");
