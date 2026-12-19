"use strict";
const { app, BrowserWindow, ipcMain, safeStorage, Menu, shell } = require("electron");
const path = require("path");
const { Vault } = require("./src/vault");
const { runUpdateCheck } = require("./src/updater");
const { readGoogleClient } = require("./src/google");
const { Services, IPC_METHODS } = require("./src/services");

if (!app.requestSingleInstanceLock()) { app.quit(); }

const RENDERER = path.join(__dirname, "renderer");
let win = null, vault = null, services = null;

/* Windows : chiffrement DPAPI via safeStorage. L'essai sans chiffrement n'existe que hors version installée (essais sous Linux). */
const insecure = () => !app.isPackaged && process.env.AGOA_INSECURE_VAULT === "1";
const cipher = {
  encrypt: (s) => {
    if (insecure()) return Buffer.from(s, "utf8");
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Chiffrement Windows indisponible.");
    return safeStorage.encryptString(s);
  },
  decrypt: (b) => (insecure() ? b.toString("utf8") : safeStorage.decryptString(b))
};

/* Un seul format de réponse : { ok, value } ou { ok:false, code, message } (les erreurs perdent leur code à travers l'IPC).
   Seules les pages de renderer/ peuvent appeler. */
function handle(name, fn) {
  ipcMain.handle(name, async (event, ...args) => {
    const url = event.senderFrame && event.senderFrame.url || "";
    if (!url.startsWith("file://") || !decodeURIComponent(url).replace(/\\/g, "/").includes("/renderer/")) return { ok: false, code: "forbidden", message: "Appel refusé." };
    try { return { ok: true, value: await fn(...args) }; }
    catch (e) { return { ok: false, code: e.code || "error", message: e.message || String(e) }; }
  });
}

function pushToWindow(channel, ...args) { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args); }

/* Canaux « rdv:<méthode> » : toute la logique est dans src/services.js. */
function registerIpc() {
  handle("app:state", () => ({ version: app.getVersion(), name: "AGOA RDV" }));
  for (const m of IPC_METHODS) handle("rdv:" + m, (...args) => services[m](...args));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600, backgroundColor: "#FAF9F6", title: "AGOA RDV", show: false,
    icon: path.join(__dirname, "build", "icon.png"), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.setMenuBarVisibility(false);
  /* liens externes (Google Maps, brouillon Gmail) : ouverts dans le navigateur par défaut, jamais dans l'application */
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/(www\.google\.com\/maps\/|mail\.google\.com\/)/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => { if (!url.startsWith("file://")) e.preventDefault(); });
  win.on("closed", () => { win = null; });
  win.loadFile(path.join(RENDERER, "index.html"));
  win.once("ready-to-show", () => win.show());
}

app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

/* Mise à jour au démarrage (version installée seulement) ; ne bloque jamais l'ouverture au-delà du délai. */
async function checkUpdate() {
  if (!app.isPackaged || process.env.AGOA_NO_UPDATE === "1") return;
  let updater = null;
  try { updater = require("electron-updater").autoUpdater; } catch (e) { console.error(e); return; }
  const result = await runUpdateCheck({
    updater, onStatus: (s) => console.log("[AGOA RDV]", s.text || ""), isPackaged: true,
    checkTimeoutMs: Number(process.env.AGOA_UPDATE_TIMEOUT_MS) || 12000
  });
  if (result.action === "restart") { try { updater.quitAndInstall(false, true); return "restart"; } catch (e) { console.error(e); } }
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  vault = new Vault(path.join(app.getPath("userData"), "vault.json"), cipher);
  const googleClient = readGoogleClient(
    [path.join(process.resourcesPath || "", "google-client.json"), path.join(__dirname, "resources", "google-client.json")], process.env);
  services = new Services({ vault, googleClient, dataDir: app.getPath("userData"), openExternal: (url) => shell.openExternal(url) });
  registerIpc();
  if (await checkUpdate() === "restart") return;
  createWindow();
  /* réponses aux propositions : à l'ouverture puis toutes les 5 min (seulement une fois connecté à Google) */
  services.startReplyTimer((ids) => pushToWindow("rdv:replies", ids)).catch((e) => console.error(e));
  app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on("window-all-closed", () => app.quit());
