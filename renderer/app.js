"use strict";
window.agoa.appState().then((s) => { document.getElementById("v").textContent = "Version " + s.version + " — squelette."; });
