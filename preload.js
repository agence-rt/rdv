"use strict";
const { contextBridge, ipcRenderer } = require("electron");

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (r && r.ok) return r.value;
  const err = new Error((r && r.message) || "Erreur"); err.code = (r && r.code) || "error"; throw err;
}

/* même liste que IPC_METHODS de src/services.js (le preload sandboxé ne peut pas charger ce module) */
const METHODS = ["state", "lookup", "list", "createRequest", "propose", "dayView", "prepareMail", "checkReplies", "confirm", "cancel",
  "setMapsKey", "getSettings", "saveSettings", "signIn", "signOut", "recentThreads", "previewMail", "parseThreadLink", "updateRequest"];

const api = { appState: () => call("app:state") };
for (const m of METHODS) api[m] = (...args) => call("rdv:" + m, ...args);
/** Réponses reçues (ids des demandes) : à l'ouverture puis toutes les 5 min. Renvoie une fonction de désabonnement. */
api.onReplies = (fn) => {
  const h = (_e, ids) => fn(ids);
  ipcRenderer.on("rdv:replies", h);
  return () => ipcRenderer.removeListener("rdv:replies", h);
};

contextBridge.exposeInMainWorld("agoa", api);
