"use strict";
window.agoa.state().then((s) => { document.getElementById("v").textContent = "Version " + s.version + " — squelette."; });
