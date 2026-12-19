"use strict";
const { contextBridge, ipcRenderer } = require("electron");

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (r && r.ok) return r.value;
  const err = new Error((r && r.message) || "Erreur"); err.code = (r && r.code) || "error"; throw err;
}

contextBridge.exposeInMainWorld("agoa", {
  state: () => call("app:state")
});
