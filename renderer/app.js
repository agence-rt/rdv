"use strict";
/* Interface de AGOA RDV. Ne parle qu'à window.agoa (preload) ; tout le DOM est construit avec textContent (aucune donnée en innerHTML).
   initApp(document, agoa, { mapApi, now }) : point d'entrée, aussi utilisé par les tests (jsdom). */
(function (root) {
  const TZ = "Europe/Paris";
  const LABELS = {
    statut: { a_planifier: "À planifier", proposes: "Créneaux proposés", en_validation: "En cours de validation", confirme: "Confirmé", annule: "Annulé" },
    urgence: { critique: "Critique", urgent: "Urgent", normal: "Normal", non_urgent: "Non urgent" },
    format: { site: "Sur site", visio: "Visio", ag: "AG" }
  };
  /* couleurs Google Agenda : 4 rose, 3 violet foncé, 1 violet clair, 9 bleu (vide et 7 = sur site à confirmer) ; le reste en gris */
  const COLOR_KEY = (id) => (["4", "3", "1", "9"].includes(String(id)) ? String(id) : (id === "" || id == null || String(id) === "7" ? "9" : "x"));
  const DAY_START = 8 * 60, DAY_END = 20 * 60, PX_MIN = 0.9;

  /* ---------- dates (Europe/Paris) ---------- */
  const partsFmt = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const parts = (d) => { const p = Object.fromEntries(partsFmt.formatToParts(new Date(d)).map((x) => [x.type, x.value])); return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute }; };
  const pad = (n) => String(n).padStart(2, "0");
  const keyOf = (d) => { const p = parts(d); return `${p.y}-${pad(p.mo)}-${pad(p.d)}`; };
  const keyDate = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d, 12)); };
  const addDays = (k, n) => { const d = keyDate(k); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const weekday = (k) => keyDate(k).getUTCDay();   // 0 = dimanche
  const mondayOf = (k) => addDays(k, -((weekday(k) + 6) % 7));
  const minutesOf = (d) => { const p = parts(d); return p.h * 60 + p.mi; };
  const fmtLong = new Intl.DateTimeFormat("fr-FR", { timeZone: TZ, weekday: "long", day: "numeric", month: "long" });
  const fmtShort = new Intl.DateTimeFormat("fr-FR", { timeZone: TZ, weekday: "short", day: "numeric" });
  const fmtDM = new Intl.DateTimeFormat("fr-FR", { timeZone: TZ, day: "numeric", month: "short" });
  const hm = (d) => { const p = parts(d); return `${pad(p.h)} h ${pad(p.mi)}`; };
  const slotKey = (s) => new Date(s.start).toISOString();
  const slotLabel = (s) => `${fmtLong.format(new Date(s.start))}, ${hm(s.start)} – ${hm(s.end)}`;

  function initApp(doc, agoa, deps) {
    deps = deps || {};
    const win = doc.defaultView;
    const now = deps.now || (() => new Date());
    const mapApi = deps.mapApi || (typeof window !== "undefined" ? window.AgoaMap : null);
    const S = {
      view: "planning", state: { google: false, ragic: false, mapsKey: false, champsManquants: [] }, requests: [], replies: new Set(),
      settings: null, mode: "week", day: keyOf(now()), mapDay: null, days: {}, maps: {}, prop: null, filter: "all", mailKeys: null
    };
    const $ = (s, r) => (r || doc).querySelector(s);

    /* ---------- construction du DOM ---------- */
    function el(tag, props, ...kids) {
      const e = doc.createElement(tag);
      for (const [k, v] of Object.entries(props || {})) {
        if (v == null || v === false) continue;
        if (k === "class") e.className = v;
        else if (k === "text") e.textContent = v;
        else if (k === "data") Object.assign(e.dataset, v);
        else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
        else if (k === "value" || k === "checked" || k === "disabled" || k === "hidden") e[k] = v;
        else e.setAttribute(k, v === true ? "" : v);
      }
      for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : doc.createTextNode(String(c)));
      return e;
    }
    const field = (label, id, props, tag) => el("label", { class: "fld" }, el("span", { text: label }), el(tag || "input", { id, ...(props || {}) }));
    const select = (id, opts, value) => el("select", { id }, Object.entries(opts).map(([v, t]) => el("option", { value: v, text: t, ...(v === value ? { selected: true } : {}) })));
    const clear = (e) => { while (e.firstChild) e.removeChild(e.firstChild); return e; };

    /* ---------- notifications, fenêtres, actions ---------- */
    let toastTimer = null;
    function toast(msg) {
      const t = $("#toast"); t.textContent = msg; t.hidden = false;
      clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 8000);
    }
    /** Fenêtre dans l'application (jamais window.confirm). `build(close)` renvoie le contenu ; close(v) la ferme. */
    function openModal(title, build) {
      return new Promise((resolve) => {
        const m = $("#modal");
        const close = (v) => { m.hidden = true; clear(m); doc.removeEventListener("keydown", onKey); resolve(v); };
        const onKey = (e) => { if (e.key === "Escape") close(false); };
        doc.addEventListener("keydown", onKey);
        clear(m).append(el("div", { class: "backdrop" }, el("div", { class: "dialog", role: "dialog", "aria-modal": "true" }, el("h3", { text: title }), build(close))));
        m.hidden = false;
      });
    }
    const ask = (title, text, okLabel) => openModal(title, (close) => el("div", null, el("p", { text }),
      el("div", { class: "row end" }, el("button", { id: "modal-no", type: "button", text: "Retour", onclick: () => close(false) }),
        el("button", { id: "modal-ok", type: "button", class: "primary", text: okLabel, onclick: () => close(true) }))));

    /** Exécute un appel en désactivant les boutons ; une erreur s'affiche dans la notification (message français de l'IPC). */
    async function act(btns, fn) {
      const list = [].concat(btns).filter(Boolean);
      if (list.some((b) => b.dataset.busy)) return undefined;
      list.forEach((b) => { b.dataset.busy = "1"; b.disabled = true; });
      try { return await fn(); }
      catch (e) { toast((e && e.message) || "Une erreur est survenue."); return undefined; }
      finally { list.forEach((b) => { delete b.dataset.busy; b.disabled = false; }); }
    }

    /* ---------- navigation ---------- */
    const ENTER = {};
    function show(view) {
      S.view = view;
      for (const v of ["planning", "demandes", "form", "proposition", "mail", "reglages"]) $("#view-" + v).hidden = v !== view;
      const nav = view === "proposition" || view === "mail" ? "demandes" : view;
      doc.querySelectorAll("#nav [data-view]").forEach((b) => { if (b.dataset.view === nav) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); });
      return ENTER[view] ? ENTER[view]() : undefined;
    }
    doc.addEventListener("click", (e) => {
      const b = e.target.closest && e.target.closest("[data-view]");
      if (b) show(b.dataset.view);
    });

    /* ---------- état, bandeaux ---------- */
    async function refreshState() {
      try { S.state = await agoa.state(); } catch (e) { toast(e.message); }
      const st = S.state, bar = clear($("#status"));
      bar.append(
        el("span", { class: "dot " + (st.google ? "ok" : "ko"), text: st.google ? "Google connecté" : "Google déconnecté" }),
        el("span", { class: "dot " + (st.ragic ? "ok" : "ko"), text: st.ragic ? "Ragic" : "Ragic absent" }),
        el("span", { class: "dot " + (st.mapsKey ? "ok" : "warn"), text: st.mapsKey ? "Temps Google Maps" : "Temps estimés" }));
      const bn = clear($("#banners"));
      if (!st.google) bn.append(el("div", { class: "banner" }, "Connectez-vous à Google pour lire l’agenda et préparer les mails. ", el("button", { type: "button", id: "btn-signin-banner", text: "Se connecter", onclick: (e) => signIn(e.currentTarget) })));
      if (!st.mapsKey) bn.append(el("div", { class: "banner warn", text: "Clé Google Maps absente : les temps de trajet à vélo sont estimés (Réglages)." }));
      if ((st.champsManquants || []).length) bn.append(el("div", { class: "banner warn", text: "Champs manquants dans la feuille RDV de Ragic : " + st.champsManquants.join(", ") }));
    }
    async function signIn(btn) {
      await act(btn, async () => { await agoa.signIn(); await refreshState(); await checkReplies(true); if (S.view === "planning") await loadPlanning(); if (S.view === "reglages") await ENTER.reglages(); });
    }

    /* ---------- réponses reçues ---------- */
    function setReplies(ids) {
      S.replies = new Set((ids || []).map(String));
      const n = $("#nav-replies"); n.hidden = !S.replies.size; n.textContent = String(S.replies.size);
      if (S.view === "demandes") renderList();
    }
    async function checkReplies(quiet) {
      try { setReplies(await agoa.checkReplies()); } catch (e) { if (!quiet) throw e; }
    }
    if (typeof agoa.onReplies === "function") agoa.onReplies((ids) => setReplies(ids));

    /* ---------- cartes ---------- */
    function mapFor(name, elId) {
      if (S.maps[name] !== undefined) return S.maps[name];
      let m = null;
      try { m = mapApi ? mapApi.create($("#" + elId)) : null; } catch (e) { m = null; }
      if (!m) $("#" + elId).textContent = "Carte indisponible.";
      S.maps[name] = m;
      return m;
    }
    const agenceFrom = (poly) => (poly && poly[0] ? { lat: poly[0][0], lon: poly[0][1] } : null);
    const agenceAdresse = () => (S.settings && S.settings.rules && S.settings.rules.agencyAddress) || "47 avenue Mathurin Moreau 75019 Paris";
    function draw(name, elId, data, linkId, linkStops) {
      const m = mapFor(name, elId);
      if (m && mapApi) mapApi.drawDay(m, { stops: data.stops || [], polylineVerte: data.polylineVerte, polylineRouge: data.polylineRouge, agence: agenceFrom(data.polylineVerte), nouveau: data.nouveau });
      const a = $("#" + linkId);
      if (a && mapApi) {
        const st = linkStops || data.stops || [];
        a.setAttribute("href", mapApi.mapsUrl(agenceAdresse(), st));
        const nt = $("#" + linkId + "-notice"); if (nt) nt.hidden = !(mapApi.truncated && mapApi.truncated(st) > 0);
      }
    }
    async function ensureSettings() { if (!S.settings) { try { S.settings = await agoa.getSettings(); } catch (e) { /* adresse par défaut */ } } }

    /* ---------- planning ---------- */
    const weekKeys = () => (S.mode === "day" ? [S.day] : [0, 1, 2, 3, 4].map((i) => addDays(mondayOf(S.day), i)));
    function calLabel() {
      const ks = weekKeys();
      return S.mode === "day" ? fmtLong.format(keyDate(ks[0])) : `${fmtDM.format(keyDate(ks[0]))} – ${fmtDM.format(keyDate(ks[4]))} ${keyDate(ks[4]).getUTCFullYear()}`;
    }
    function shiftCal(dir) {
      if (S.mode === "week") S.day = addDays(S.day, 7 * dir);
      else { let k = addDays(S.day, dir); while ([0, 6].includes(weekday(k))) k = addDays(k, dir); S.day = k; }
      S.mapDay = null; return loadPlanning();
    }
    async function loadPlanning() {
      await ensureSettings();
      const keys = weekKeys();
      $("#cal-label").textContent = calLabel();
      $("#mode-week").setAttribute("aria-pressed", String(S.mode === "week")); $("#mode-day").setAttribute("aria-pressed", String(S.mode === "day"));
      if (!S.state.google) {
        clear($("#cal")).append(el("p", { class: "empty", text: "Connectez-vous à Google pour afficher l’agenda." }));
        return;
      }
      const cal = clear($("#cal")); cal.append(el("p", { class: "empty", text: "Chargement de l’agenda…" }));
      let errored = false;
      S.days = {};
      await Promise.all(keys.map(async (k) => {
        try { S.days[k] = await agoa.dayView(k); } catch (e) { S.days[k] = { stops: [], error: true }; if (!errored) { errored = true; toast(e.message); } }
      }));
      renderCal(keys);
      const today = keyOf(now());
      if (!S.mapDay || !keys.includes(S.mapDay)) S.mapDay = keys.includes(today) ? today : keys[0];
      drawPlanningMap();
    }
    function drawPlanningMap() {
      const d = S.days[S.mapDay] || { stops: [] };
      $("#map-title").textContent = "Tournée du " + fmtLong.format(keyDate(S.mapDay));
      if (mapApi) {
        const stops = [...(d.stops || [])].sort((a, b) => a.start - b.start);
        const pts = stops.filter((s) => (s.kind === "site" || s.kind === "ag") && s.place && keyOf(s.start) === S.mapDay);
        draw("planning", "map-planning", { ...d, stops: pts }, "btn-gmaps-planning", pts);
      }
      doc.querySelectorAll(".day-col").forEach((c) => c.classList.toggle("sel", c.dataset.day === S.mapDay));
    }
    function renderCal(keys) {
      const cal = clear($("#cal"));
      const gutter = el("div", { class: "gutter" }, el("div", { class: "day-head" }));
      const body = el("div", { class: "grid-body", style: `height:${(DAY_END - DAY_START) * PX_MIN}px` });
      for (let m = DAY_START; m < DAY_END; m += 60) body.append(el("div", { class: "hour", style: `top:${(m - DAY_START) * PX_MIN}px`, text: `${pad(m / 60)} h` }));
      gutter.append(body); cal.append(gutter);
      for (const k of keys) {
        const data = S.days[k] || { stops: [] };
        const stops = [...(data.stops || [])].sort((a, b) => a.start - b.start);
        const head = el("button", { type: "button", class: "day-head", text: fmtShort.format(keyDate(k)), onclick: () => { S.mapDay = k; drawPlanningMap(); } });
        const col = el("div", { class: "day-col", data: { day: k } }, head);
        const allday = stops.filter((s) => s.kind === "allday");
        if (allday.length) col.append(el("div", { class: "allday" }, allday.map((s) => el("div", { class: "cal-event allday-ev", data: { color: "x" }, text: s.title || "Journée bloquée" }))));
        const grid = el("div", { class: "grid-body", style: `height:${(DAY_END - DAY_START) * PX_MIN}px` });
        for (let m = DAY_START; m < DAY_END; m += 60) grid.append(el("div", { class: "hline", style: `top:${(m - DAY_START) * PX_MIN}px` }));
        for (const s of stops.filter((x) => x.kind !== "allday")) {
          const a = Math.max(minutesOf(s.start), DAY_START), b = Math.min(Math.max(minutesOf(s.end), a + 20), DAY_END);
          const label = `${hm(s.start)} – ${hm(s.end)}`;
          grid.append(el("div", { class: "cal-event", data: { color: COLOR_KEY(s.colorId), kind: s.kind }, style: `top:${(a - DAY_START) * PX_MIN}px;height:${(b - a) * PX_MIN - 2}px`, title: `${s.title} — ${label}` },
            el("b", { text: s.title || "(sans titre)" }), el("span", { text: label })));
        }
        col.append(grid);
        if (data.error) col.append(el("p", { class: "empty", text: "Agenda illisible." }));
        cal.append(col);
      }
    }
    ENTER.planning = async () => { await loadPlanning(); if (mapApi && S.maps.planning) mapApi.refresh(S.maps.planning); };

    /* ---------- demandes ---------- */
    const rank = (r) => (r.statut === "annule" ? 2 : r.statut === "confirme" ? 1 : 0);
    function delai(r) {
      if (r.statut === "confirme" || r.statut === "annule") return null;
      if (!r.dateLimite) return { text: "Sans date limite", cls: "" };
      const ms = new Date(r.dateLimite) - now();
      if (ms <= 0) return { text: "Délai dépassé", cls: "late" };
      const h = ms / 3600000;
      return h < 48 ? { text: `${Math.ceil(h)} h restantes`, cls: "soon" } : { text: `${Math.ceil(h / 24)} j restants`, cls: "" };
    }
    function pill(r) { return el("span", { class: "pill u-" + r.urgence, text: LABELS.urgence[r.urgence] || r.urgence }); }
    function renderList() {
      const box = clear($("#req-list"));
      const f = S.filter;
      const rows = S.requests.filter((r) => f === "all" || r.statut === f)
        .sort((a, b) => rank(a) - rank(b) || (a.dateLimite ? new Date(a.dateLimite) : Infinity) - (b.dateLimite ? new Date(b.dateLimite) : Infinity));
      if (!rows.length) { box.append(el("p", { class: "empty", text: "Aucune demande." })); return; }
      for (const r of rows) box.append(reqRow(r));
    }
    function reqRow(r) {
      const d = delai(r), replied = S.replies.has(String(r.id));
      const acts = el("div", { class: "row end wrap" });
      const row = el("article", { class: "req-row" + (replied ? " replied" : ""), data: { id: r.id, statut: r.statut } },
        el("div", { class: "req-main" },
          el("div", { class: "req-title" }, el("b", { text: r.code }), " ", el("span", { class: "muted", text: r.adresse || "(visio)" })),
          el("div", { class: "req-meta" }, pill(r), el("span", { class: "tag", text: LABELS.format[r.format] || r.format }), el("span", { class: "tag st-" + r.statut, text: LABELS.statut[r.statut] || r.statut }),
            d && el("span", { class: "delai " + d.cls, text: d.text }), replied && el("span", { class: "badge badge-reply", text: "Réponse reçue" }))),
        acts);
      const btn = (cls, text, fn) => { const b = el("button", { type: "button", class: cls, text }); b.addEventListener("click", () => act([...row.querySelectorAll("button")], () => fn(b))); return b; };
      if (r.statut === "a_planifier") acts.append(btn("btn-propose primary", "Chercher des créneaux", () => openProposition(r, true)));
      if (r.statut === "proposes") acts.append(btn("btn-view primary", "Voir les créneaux", () => openProposition(r, false)));
      if (r.statut === "a_planifier" || r.statut === "proposes") acts.append(btn("btn-edit", "Modifier", () => openEdit(r)));
      if (r.statut === "en_validation") {
        for (const k of Object.keys(r.events || {})) {
          const sl = (r.creneaux || []).find((c) => slotKey(c) === k) || { start: k, end: k };
          acts.append(btn("btn-confirm primary", "Confirmer " + fmtShort.format(new Date(sl.start)) + " " + hm(sl.start), async () => {
            if (!(await ask("Confirmer le rendez-vous", `Confirmer le rendez-vous du ${slotLabel(sl)} ? Les autres créneaux proposés seront supprimés de l’agenda.`, "Confirmer"))) return;
            await agoa.confirm(r.id, k); await reload();
          }));
        }
      }
      if (r.statut !== "annule") {
        const hasEvents = Object.keys(r.events || {}).length > 0;
        acts.append(btn("btn-cancel", "Annuler", async () => {
          if (hasEvents && !(await ask("Annuler la demande", r.statut === "confirme"
            ? `Annuler le rendez-vous confirmé ${r.code} ? Il sera supprimé de l’agenda.`
            : `Annuler la demande ${r.code} ? Les créneaux « à confirmer » seront supprimés de l’agenda.`, "Annuler la demande"))) return;
          await agoa.cancel(r.id); await reload();
        }));
      }
      return row;
    }
    async function reload() { S.requests = await agoa.list(); renderList(); }
    ENTER.demandes = async () => { renderList(); await act([], reload); };
    $("#flt-statut").append(...Object.entries({ all: "Toutes", ...LABELS.statut }).map(([v, t]) => el("option", { value: v, text: t })));
    $("#flt-statut").addEventListener("change", (e) => { S.filter = e.target.value; renderList(); });
    $("#btn-check-replies").addEventListener("click", (e) => act(e.currentTarget, async () => { await checkReplies(false); }));

    /* ---------- formulaire ---------- */
    let lookupSeq = 0;
    function buildForm() {
      const v = clear($("#view-form"));
      v.append(el("h2", { id: "f-title", text: "Nouvelle demande de rendez-vous" }),
        el("div", { class: "form" },
          field("Code immeuble", "f-code", { autocomplete: "off", placeholder: "ex. STOUEN7" }),
          el("p", { id: "f-lookup-msg", class: "hint warn" }),
          field("Adresse exacte", "f-adresse", { placeholder: "7 avenue de Saint-Ouen 75018 Paris" }),
          el("p", { id: "f-adresse-err", class: "hint warn" }),
          el("div", { class: "cols" },
            el("label", { class: "fld" }, el("span", { text: "Format" }), select("f-format", LABELS.format, "site")),
            el("label", { class: "fld" }, el("span", { text: "Urgence" }), select("f-urgence", LABELS.urgence, "normal")),
            field("Durée (min)", "f-duree", { type: "number", min: "15", step: "15", value: "60" }),
            el("label", { class: "fld" }, el("span", { text: "Origine" }), select("f-origine", { tel: "Téléphone", mail: "Mail" }, "tel"))),
          field("Objet (titre de l’événement)", "f-objet", { placeholder: "ex. visite fissures" }),
          field("Contacts sur place", "f-contacts", { rows: "2" }, "textarea"),
          el("div", { class: "cols" },
            field("Gestionnaire", "f-gestionnaire"), field("E-mail du gestionnaire", "f-email-gest", { type: "email" }),
            field("Téléphone du gestionnaire", "f-tel-gest"), field("Code porte", "f-code-porte")),
          field("Lien du mail (Gmail)", "f-lien", { placeholder: "Collez le lien du mail ou l’identifiant du fil" }),
          el("input", { id: "f-thread", type: "hidden", value: "" }),
          el("p", { id: "f-thread-info", class: "hint" }),
          el("div", { class: "row" }, el("button", { type: "button", id: "btn-pick-thread", text: "Choisir un fil récent…", onclick: () => pickThread() }),
            el("span", { class: "grow" }),
            el("button", { type: "button", id: "btn-create", class: "primary", text: "Enregistrer et chercher des créneaux", onclick: (e) => submitForm(e.currentTarget) }))));
      $("#f-code").addEventListener("change", onCode);
      $("#f-format").addEventListener("change", () => { if ($("#f-format").value === "ag" && $("#f-duree").value === "60") $("#f-duree").value = "180"; });
      $("#f-lien").addEventListener("change", onLien);
    }
    async function onCode() {
      const code = $("#f-code").value.trim(), seq = ++lookupSeq, msg = $("#f-lookup-msg");
      msg.textContent = "";
      if (!code) return;
      let imm = null;
      try { imm = await agoa.lookup(code); } catch (e) { if (seq === lookupSeq) toast(e.message); return; }
      if (seq !== lookupSeq) return;
      if (!imm) { msg.textContent = "Immeuble inconnu dans Ragic : la saisie reste libre."; return; }
      const set = (id, val) => { if (val) $("#" + id).value = val; };
      set("f-adresse", imm.adresse); set("f-gestionnaire", imm.gestionnaire); set("f-email-gest", imm.emailGest); set("f-tel-gest", imm.telGest); set("f-code-porte", imm.codePorte);
      const c = [imm.contactLoge && "Loge : " + imm.contactLoge, imm.contactCS && "Conseil syndical : " + imm.contactCS].filter(Boolean).join("\n");
      if (c && !$("#f-contacts").value) $("#f-contacts").value = c;
      if (imm.syndic) msg.textContent = "Syndic : " + imm.syndic;
    }
    function setThread(id, info) { $("#f-thread").value = id || ""; $("#f-thread-info").textContent = id ? info || "Fil Gmail reconnu." : ""; if (id) $("#f-origine").value = "mail"; }
    async function onLien() {
      const link = $("#f-lien").value.trim();
      if (!link) { setThread(""); return; }
      let id = null;
      try { id = await agoa.parseThreadLink(link); } catch (e) { toast(e.message); return; }
      if (id) setThread(id, "Fil Gmail reconnu (" + id + ").");
      else { setThread(""); $("#f-thread-info").textContent = "Ce lien ne contient pas l’identifiant du fil : choisissez-le dans la liste."; await pickThread(); }
    }
    /** Sélecteur des fils récents (libellé « Rdv/Visio à fixer »), avec recherche. */
    function pickThread() {
      return openModal("Choisir le fil du mail", (close) => {
        const list = el("div", { class: "threads" });
        const load = async (q) => {
          clear(list).append(el("p", { class: "muted", text: "Chargement…" }));
          let items = [];
          try { items = await agoa.recentThreads(q || ""); } catch (e) { clear(list).append(el("p", { class: "hint warn", text: e.message })); return; }
          clear(list);
          if (!items.length) list.append(el("p", { class: "muted", text: "Aucun fil trouvé." }));
          for (const t of items) list.append(el("button", { type: "button", class: "thread-pick", onclick: () => { setThread(t.id, "Fil choisi : " + t.objet); close(true); } },
            el("b", { text: t.objet || "(sans objet)" }), el("span", { class: "muted", text: `${t.from || ""} — ${t.date ? fmtDM.format(new Date(t.date)) : ""}` })));
        };
        const q = el("input", { id: "tp-q", type: "search", placeholder: "Rechercher dans Gmail…" });
        q.addEventListener("keydown", (e) => { if (e.key === "Enter") load(q.value.trim()); });
        load("");
        return el("div", null, el("div", { class: "row" }, q, el("button", { type: "button", id: "tp-go", text: "Rechercher", onclick: () => load(q.value.trim()) })), list,
          el("div", { class: "row end" }, el("button", { type: "button", id: "modal-no", text: "Fermer", onclick: () => close(false) })));
      });
    }
    async function submitForm(btn) {
      const v = (id) => $("#" + id).value.trim();
      if (!v("f-code")) { toast("Indiquez le code de l’immeuble."); return; }
      if (!v("f-adresse") && v("f-format") !== "visio") { toast("Indiquez l’adresse exacte."); return; }
      const input = {
        code: v("f-code"), adresse: v("f-adresse"), format: v("f-format"), urgence: v("f-urgence"), duree: Number(v("f-duree")) || 60, origine: v("f-origine"),
        lienMail: v("f-lien"), threadId: v("f-thread"), contacts: v("f-contacts"), gestionnaire: v("f-gestionnaire"), emailGest: v("f-email-gest"),
        telGest: v("f-tel-gest"), codePorte: v("f-code-porte"), objet: v("f-objet")
      };
      await act(btn, async () => {
        let r;
        if (S.editId) {
          const { code, lienMail, threadId, origine, ...patch } = input;
          r = await agoa.updateRequest(S.editId, patch);
        } else r = await agoa.createRequest(input);
        $("#f-adresse-err").textContent = "";
        try { await openProposition(r, true); }
        catch (e) { await openEdit(r, e.message); toast(e.message); return; }
        S.editId = null; buildForm();
      });
    }
    /** Formulaire prérempli pour corriger une demande « À planifier » ou « Créneaux proposés » ; `error` s'affiche près de l'adresse. */
    async function openEdit(r, error) {
      buildForm(); S.editId = r.id;
      const set = (id, v) => { $("#" + id).value = v == null ? "" : String(v); };
      $("#f-title").textContent = "Modifier la demande " + r.code;
      set("f-code", r.code); $("#f-code").readOnly = true;
      set("f-adresse", r.adresse); set("f-format", r.format); set("f-urgence", r.urgence); set("f-duree", r.duree); set("f-origine", r.origine || "tel");
      set("f-objet", r.objet); set("f-contacts", r.contacts); set("f-gestionnaire", r.gestionnaire); set("f-email-gest", r.emailGest);
      set("f-tel-gest", r.telGest); set("f-code-porte", r.codePorte); set("f-lien", r.lienMail); set("f-thread", r.threadId);
      $("#f-lien").readOnly = true; $("#btn-pick-thread").hidden = true;
      $("#btn-create").textContent = "Enregistrer et chercher des créneaux";
      $("#f-adresse-err").textContent = error || "";
      S.keepEdit = true; await show("form"); S.keepEdit = false;
    }
    ENTER.form = () => { if (!$("#f-code") || (S.editId && !S.keepEdit)) { S.editId = null; buildForm(); } };

    /* ---------- proposition ---------- */
    function buildProp() {
      clear($("#view-proposition")).append(el("div", { class: "split" },
        el("div", { class: "pane" },
          el("div", { class: "toolbar" }, el("button", { type: "button", "data-view": "demandes", text: "‹ Demandes" }), el("h2", { id: "prop-title" })),
          el("p", { id: "prop-sub", class: "muted" }), el("p", { id: "prop-msg", class: "note", hidden: true }),
          el("div", { id: "prop-cards", class: "cards" }),
          el("div", { class: "row end" },
            el("button", { type: "button", id: "btn-recompute", text: "Recalculer", onclick: (e) => act(e.currentTarget, () => openProposition(S.prop.r, true)) }),
            el("button", { type: "button", id: "btn-prepare", class: "primary", text: "Préparer le mail", disabled: true, onclick: (e) => prepare(e.currentTarget) }))),
        el("div", { class: "pane map-pane" },
          el("div", { class: "toolbar" }, el("strong", { text: "Tournée" }), el("span", { class: "grow" }), el("a", { id: "btn-gmaps", class: "linkbtn", href: "#", target: "_blank", rel: "noopener", text: "Ouvrir dans Google Maps" })),
          el("div", { id: "map-prop", class: "map" }),
          el("p", { class: "legend" }, el("span", { class: "sw sw-green" }), " trajet existant   ", el("span", { class: "sw sw-red" }), " ajout proposé ", el("span", { id: "btn-gmaps-notice", class: "warn", hidden: true, text: "— Google Maps : 9 étapes max, tournée tronquée" })))));
    }
    /** Ouvre l'écran Proposition ; `compute` : lance la recherche de créneaux (sinon affiche ceux déjà enregistrés). */
    async function openProposition(r, compute) {
      let slots = r.creneaux || [], horsDelai = false, message = "";
      if (compute) { const res = await agoa.propose(r.id); slots = res.slots; horsDelai = res.horsDelai; message = res.message || ""; }
      if (!$("#prop-cards")) buildProp();
      S.prop = { r, slots, active: null };
      await show("proposition");
      $("#prop-title").textContent = `Créneaux proposés — ${r.code}`;
      clear($("#prop-sub")).append(`${r.adresse || "visio"} · `, pill(r), ` · ${r.duree} min`);
      const msg = $("#prop-msg"); msg.hidden = !(message || horsDelai);
      msg.textContent = [horsDelai && "Aucun créneau dans le délai : les créneaux proposés sont hors délai.", message].filter(Boolean).join(" ");
      renderCards();
      if (mapApi && S.maps.prop) mapApi.refresh(S.maps.prop);
      if (slots.length) await selectSlot(slotKey(slots[0]));
    }
    function renderCards() {
      const box = clear($("#prop-cards"));
      if (!S.prop.slots.length) box.append(el("p", { class: "empty", text: "Aucun créneau trouvé pour cette demande." }));
      for (const s of S.prop.slots) {
        const key = slotKey(s);
        const chk = el("input", { type: "checkbox", class: "slot-check", "aria-label": "Proposer ce créneau" });
        chk.addEventListener("change", updatePrepare);
        chk.addEventListener("click", (e) => e.stopPropagation());
        const card = el("div", { class: "slot-card", data: { key }, onclick: () => selectSlot(key) },
          el("div", { class: "slot-head" }, chk, el("div", null, el("b", { text: fmtLong.format(new Date(s.start)) }), el("div", { class: "slot-time", text: `${hm(s.start)} – ${hm(s.end)}` }))),
          el("div", { class: "slot-meta" }, el("span", { text: `+${s.detourMin} min de détour` }), el("span", { text: `${s.nbDansDemiJournee} rdv dans la demi-journée` }),
            s.horsDelai && el("span", { class: "badge badge-hors", text: "hors délai" }), s.source === "estime" && el("span", { class: "badge badge-est", text: "temps estimés" })));
        box.append(card);
      }
      updatePrepare();
    }
    const checkedKeys = () => [...doc.querySelectorAll("#prop-cards .slot-card")].filter((c) => $(".slot-check", c).checked).map((c) => c.dataset.key);
    function updatePrepare() { const b = $("#btn-prepare"); if (b && !b.dataset.busy) b.disabled = checkedKeys().length === 0; }
    async function selectSlot(key) {
      const s = S.prop.slots.find((x) => slotKey(x) === key);
      if (!s) return;
      S.prop.active = key;
      doc.querySelectorAll("#prop-cards .slot-card").forEach((c) => c.classList.toggle("sel", c.dataset.key === key));
      await act([], async () => {
        const d = await agoa.dayView(s.dayKey, s, S.prop.r.id);
        if (S.prop.active !== key) return;   // un autre créneau a été choisi entre-temps
        const tour = [...(d.stops || [])].filter((x) => (x.kind === "site" || x.kind === "ag" || x.kind === "visio") && x.place).sort((a, b) => a.start - b.start);
        const at = Math.min(Math.max(Number(s.insertAt) || 1, 1), tour.length + 1);
        const withNew = [...tour]; withNew.splice(at - 1, 0, { kind: "site", place: s.place, start: s.start });
        draw("prop", "map-prop", { ...d, nouveau: s.place }, "btn-gmaps", withNew);
      });
    }
    async function prepare(btn) {
      const keys = checkedKeys();
      if (!keys.length) return;
      await act(btn, async () => {
        const p = await agoa.previewMail(S.prop.r.id, keys);
        S.mailKeys = keys;
        renderMail(p, keys);
        await show("mail");
      });
      updatePrepare();
    }

    /* ---------- mail ---------- */
    function renderMail(p, keys) {
      const r = S.prop.r;
      const slots = keys.map((k) => S.prop.slots.find((x) => slotKey(x) === k)).filter(Boolean);
      const actions = el("div", { id: "mail-actions", class: "row end" });
      clear($("#view-mail")).append(el("div", { class: "mail" },
        el("div", { class: "toolbar" }, el("button", { type: "button", id: "btn-mail-back", text: "‹ Créneaux", onclick: () => show("proposition") }), el("h2", { text: "Mail de proposition — " + r.code })),
        el("p", { class: "muted", text: p.dansLeFil ? "Réponse dans le fil Gmail de la demande." : "Nouveau mail (demande reçue par téléphone)." }),
        el("dl", { class: "mailhead" }, el("dt", { text: "À" }), el("dd", { id: "mail-to", text: (p.to || []).join(", ") }), el("dt", { text: "Objet" }), el("dd", { id: "mail-subject", text: p.subject })),
        el("pre", { id: "mail-body", class: "mailbody", text: p.body }),
        el("p", { class: "note", text: `Créer le brouillon inscrit aussi ${slots.length > 1 ? "les " + slots.length + " créneaux" : "le créneau"} « à confirmer » dans l’agenda. Aucun mail n’est envoyé : le brouillon reste à relire et à envoyer dans Gmail.` }),
        actions));
      actions.append(el("button", { type: "button", id: "btn-draft", class: "primary", text: "Créer le brouillon", onclick: (e) => createDraft(e.currentTarget, keys, actions) }));
    }
    async function createDraft(btn, keys, actions) {
      await act([btn, $("#btn-mail-back")], async () => {
        const res = await agoa.prepareMail(S.prop.r.id, keys);
        clear(actions).append(
          el("a", { id: "draft-link", class: "linkbtn primary", href: res.draftLink, target: "_blank", rel: "noopener", text: "Ouvrir le brouillon dans Gmail" }),
          el("button", { type: "button", id: "btn-mail-done", text: "Voir les demandes", onclick: () => show("demandes") }));
        $("#btn-mail-back").hidden = true;
        toast("Brouillon créé. Les créneaux sont inscrits « à confirmer » dans l’agenda.");
      });
    }

    /* ---------- réglages ---------- */
    const num = (id) => { const n = Number($("#" + id).value.replace(",", ".")); return Number.isFinite(n) ? n : NaN; };
    async function renderSettings() {
      let s;
      try { s = S.settings = await agoa.getSettings(); } catch (e) { toast(e.message); return; }
      const r = s.rules, d = r.delays || {};
      const nf = (label, id, val, attrs) => field(label, id, { type: "number", step: "any", min: "0", value: String(val), ...(attrs || {}) });
      const v = clear($("#view-reglages"));
      v.append(el("h2", { text: "Réglages" }),
        el("fieldset", null, el("legend", { text: "Google" }),
          el("p", { text: S.state.google ? "Connecté à Google." : "Non connecté." }),
          el("div", { class: "row" }, !S.state.google && el("button", { type: "button", id: "btn-signin", class: "primary", text: "Se connecter à Google", onclick: (e) => signIn(e.currentTarget) }),
            S.state.google && el("button", { type: "button", id: "btn-signout", text: "Se déconnecter", onclick: (e) => act(e.currentTarget, async () => { await agoa.signOut(); await refreshState(); await renderSettings(); }) }))),
        el("fieldset", null, el("legend", { text: "Clé Google Maps (Routes API)" }),
          el("p", { class: "muted", text: S.state.mapsKey ? "Une clé est enregistrée (chiffrée sur ce poste). Saisissez-en une nouvelle pour la remplacer." : "Aucune clé : les temps de trajet sont estimés." }),
          el("div", { class: "row" }, el("input", { id: "s-maps", type: "password", autocomplete: "off", placeholder: "Clé d’API" }),
            el("button", { type: "button", id: "btn-save-maps", text: "Enregistrer la clé", onclick: (e) => act(e.currentTarget, async () => {
              const k = $("#s-maps").value.trim(); if (!k) { toast("Saisissez la clé."); return; }
              await agoa.setMapsKey(k); $("#s-maps").value = ""; await refreshState(); await renderSettings(); toast("Clé enregistrée."); }) }))),
        el("fieldset", null, el("legend", { text: "Vélo" }),
          el("div", { class: "cols" }, nf("Vitesse (km/h)", "s-kmh", r.bike.kmh), nf("Coefficient (vol d’oiseau)", "s-coef", r.bike.coefficient), nf("Marge par trajet (min)", "s-margin", r.bike.marginMin))),
        el("fieldset", null, el("legend", { text: "Horaires des demi-journées" }),
          el("div", { class: "cols" }, field("Matin — début", "s-am-start", { type: "time", value: r.am.start }), field("Matin — fin", "s-am-end", { type: "time", value: r.am.end }),
            field("Après-midi — début", "s-pm-start", { type: "time", value: r.pm.start }), field("Après-midi — fin", "s-pm-end", { type: "time", value: r.pm.end }))),
        el("fieldset", null, el("legend", { text: "Délais et durées" }),
          el("div", { class: "cols" }, nf("Critique (heures)", "s-d-critique", (d.critique && d.critique.hours) || 48), nf("Urgent (jours)", "s-d-urgent", (d.urgent && d.urgent.days) || 7),
            nf("Normal (jours)", "s-d-normal", (d.normal && d.normal.days) || 14), nf("Non urgent : recherche (jours)", "s-d-nonurgent", r.nonUrgentSearchDays),
            nf("Durée d’un rdv (min)", "s-duree", r.defaultDuration), nf("Durée d’une AG (min)", "s-ag", r.agMinutes))),
        el("fieldset", null, el("legend", { text: "Modèle du mail" }),
          el("p", { class: "muted", text: "Marqueurs : {{creneaux}}, {{adresse}}, {{code}}, {{format}}." }),
          el("textarea", { id: "s-template", rows: "9" })),
        el("div", { class: "row end" }, el("button", { type: "button", id: "btn-defaults", text: "Valeurs par défaut", onclick: (e) => act(e.currentTarget, async () => { S.settings = await agoa.saveSettings({ reset: true }); await renderSettings(); toast("Valeurs par défaut rétablies."); }) }),
          el("button", { type: "button", id: "btn-save-settings", class: "primary", text: "Enregistrer", onclick: (e) => saveSettings(e.currentTarget) })));
      $("#s-template").value = s.mailTemplate || "";
    }
    async function saveSettings(btn) {
      const n = { kmh: num("s-kmh"), coefficient: num("s-coef"), marginMin: num("s-margin"), critique: num("s-d-critique"), urgent: num("s-d-urgent"), normal: num("s-d-normal"),
        nonUrgentSearchDays: num("s-d-nonurgent"), defaultDuration: num("s-duree"), agMinutes: num("s-ag") };
      const invalid = Object.entries(n).some(([k, x]) => !Number.isFinite(x) || (k === "marginMin" ? x < 0 : x <= 0));   // nombres > 0 ; marge ≥ 0
      if (invalid) { toast("Réglages invalides : vérifiez les nombres saisis."); return; }
      const t = (id) => $("#" + id).value;
      const payload = { rules: {
        bike: { kmh: n.kmh, coefficient: n.coefficient, marginMin: n.marginMin },
        am: { start: t("s-am-start"), end: t("s-am-end") }, pm: { start: t("s-pm-start"), end: t("s-pm-end") },
        delays: { critique: { hours: n.critique }, urgent: { days: n.urgent }, normal: { days: n.normal } },
        nonUrgentSearchDays: n.nonUrgentSearchDays, defaultDuration: n.defaultDuration, agMinutes: n.agMinutes
      }, mailTemplate: t("s-template") };
      await act(btn, async () => { S.settings = await agoa.saveSettings(payload); toast("Réglages enregistrés."); });
    }
    ENTER.reglages = renderSettings;

    /* ---------- barre du planning ---------- */
    $("#cal-prev").addEventListener("click", () => act([], () => shiftCal(-1)));
    $("#cal-next").addEventListener("click", () => act([], () => shiftCal(1)));
    $("#cal-today").addEventListener("click", () => { S.day = keyOf(now()); S.mapDay = null; return act([], loadPlanning); });
    $("#mode-week").addEventListener("click", () => { S.mode = "week"; S.mapDay = null; return act([], loadPlanning); });
    $("#mode-day").addEventListener("click", () => { S.mode = "day"; if (S.mapDay) S.day = S.mapDay; if ([0, 6].includes(weekday(S.day))) S.day = addDays(mondayOf(S.day), weekday(S.day) === 0 ? 1 : 4); S.mapDay = null; return act([], loadPlanning); });

    /* ---------- démarrage ---------- */
    const ready = (async () => {
      await refreshState();
      await ensureSettings();
      try { S.requests = await agoa.list(); } catch (e) { toast(e.message); }
      if (S.state.google) await checkReplies(true);
      await show("planning");
    })();
    return { ready, show, state: S };
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { initApp };
  if (typeof window !== "undefined" && window.agoa && typeof document !== "undefined" && !window.__AGOA_NO_AUTOSTART) initApp(document, window.agoa);
})(typeof window !== "undefined" ? window : globalThis);
