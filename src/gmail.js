"use strict";
/* Gmail (API REST) : lecture d'un fil, brouillon de réponse ou nouveau brouillon, détection d'une réponse externe, analyse d'un lien.
   Aucun mail n'est envoyé : seuls des brouillons sont créés. `auth.request()` (GoogleAuth) fournit les appels authentifiés (JSON). */
const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const DEFAULT_QUERY = 'label:"Rdv/Visio à fixer" newer_than:30d';
const DEFAULT_DOMAIN = "remithollet.fr";
const THREAD_HEADERS = ["From", "To", "Cc", "Subject", "Delivered-To", "Message-ID"];

/** "Nom <a@b.fr>, c@d.fr" -> [{ nom, email }] */
function parseAddresses(h) {
  const out = [];
  String(h || "").replace(/("([^"]*)"|[^,<]*?)\s*<([^>]+)>|([^,\s<>]+@[^,\s<>]+)/g, (_m, nm, quoted, mail, bare) => {
    const email = String(mail || bare || "").trim().toLowerCase();
    if (email) out.push({ nom: String(quoted != null ? quoted : (nm || "")).replace(/^"|"$/g, "").trim(), email });
    return "";
  });
  return out;
}
const decodeWord = (s) => String(s || "").replace(/=\?UTF-8\?([BQ])\?([^?]*)\?=/gi, (_m, enc, txt) => {
  try { return enc.toUpperCase() === "B" ? Buffer.from(txt, "base64").toString("utf8") : Buffer.from(txt.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (_x, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8"); } catch (e) { return txt; }
});

/** Réponse Gmail (format metadata) -> fil normalisé (messages triés par date). */
function normalizeThread(t) {
  const msgs = (t.messages || []).map((m) => {
    const h = {}; ((m.payload && m.payload.headers) || []).forEach((x) => { h[x.name.toLowerCase()] = x.value; });
    const from = parseAddresses(h.from)[0] || { nom: "", email: "" };
    return {
      id: m.id, messageId: h["message-id"] || "", t: Number(m.internalDate) || 0, from: { nom: decodeWord(from.nom), email: from.email },
      to: parseAddresses(h.to).concat(parseAddresses(h["delivered-to"])), cc: parseAddresses(h.cc),
      objet: decodeWord(h.subject || ""), labels: m.labelIds || [], snippet: m.snippet || ""
    };
  }).sort((a, b) => a.t - b.t);
  return { id: t.id, objet: msgs.length ? msgs[0].objet : "", messages: msgs };
}

const isDraft = (m) => (m.labels || []).includes("DRAFT");
const sent = (thread) => ((thread && thread.messages) || []).filter((m) => !isDraft(m));

/** Nombre de messages du fil, brouillons exclus. */
const countMessages = (thread) => sent(thread).length;

/** Vrai si, parmi les messages hors brouillon arrivés après les `sinceCount` premiers, l'un vient d'une adresse hors du domaine. */
function hasExternalReply(thread, sinceCount, domain = DEFAULT_DOMAIN) {
  const suffix = "@" + String(domain).toLowerCase();
  return sent(thread).slice(sinceCount || 0).some((m) => !String(m.from.email || "").toLowerCase().endsWith(suffix));
}

/** Objet d'une réponse : « Re: » + objet, sans doubler. */
function replySubject(objet) {
  const s = String(objet || "").trim();
  return /^re\s*:/i.test(s) ? s : ("Re: " + s).trim();
}

/** Identifiant de fil de l'API : hexadécimal (≥ 16 caractères) seul, en paramètre th=, ou dernier segment d'une URL. Sinon null (jamais d'identifiant inventé). */
function threadIdFromLink(link) {
  const s = String(link == null ? "" : link).trim();
  const HEX = /^[0-9a-f]{16,}$/i;
  if (!s) return null;
  if (HEX.test(s)) return s.toLowerCase();
  const th = /[?&]th=([0-9a-f]{16,})(?:[&#]|$)/i.exec(s);
  if (th) return th[1].toLowerCase();
  const last = s.split("#").pop().split("?")[0].split("/").filter(Boolean).pop() || "";
  return HEX.test(last) ? last.toLowerCase() : null;
}

const draftLink = (messageId) => "https://mail.google.com/mail/u/0/#drafts?compose=" + encodeURIComponent(messageId);

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const wrap76 = (b64) => b64.replace(/(.{76})/g, "$1\r\n");
const encSubject = (s) => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

/** Message MIME (From omis : Gmail le renseigne). */
function buildMime({ to = [], cc = [], subject, body, inReplyTo }) {
  const lines = [to.length ? `To: ${to.join(", ")}` : null, cc.length ? `Cc: ${cc.join(", ")}` : null,
    `Subject: ${encSubject(String(subject || ""))}`, inReplyTo ? `In-Reply-To: ${inReplyTo}` : null, inReplyTo ? `References: ${inReplyTo}` : null,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
    wrap76(Buffer.from(String(body || "").replace(/\r?\n/g, "\r\n"), "utf8").toString("base64"))].filter((x) => x !== null);
  return lines.join("\r\n");
}

class Gmail {
  constructor({ auth }) { this.auth = auth; }

  /** Fils récents : [{ id, objet, from, date }] (date du dernier message hors brouillon). */
  async recentThreads({ q } = {}) {
    const j = await this.auth.request(`${BASE}/threads?maxResults=20&q=${encodeURIComponent(q || DEFAULT_QUERY)}`);
    const out = [];
    for (const t of (j && j.threads) || []) {
      const th = await this.getThread(t.id);
      const last = sent(th).slice(-1)[0] || th.messages.slice(-1)[0];
      if (!last) continue;
      const f = last.from;
      out.push({ id: th.id || t.id, objet: th.objet, from: f.nom ? `${f.nom} <${f.email}>` : f.email, date: new Date(last.t) });
    }
    return out;
  }

  async getThread(id) {
    const hs = THREAD_HEADERS.map((h) => "metadataHeaders=" + h).join("&");
    return normalizeThread(await this.auth.request(`${BASE}/threads/${encodeURIComponent(id)}?format=metadata&${hs}`));
  }

  /** Crée un brouillon (réponse dans le fil si threadId). Renvoie { draftId, messageId }. */
  async createDraft({ to = [], cc = [], subject, body, threadId, inReplyTo }) {
    const message = { raw: b64url(Buffer.from(buildMime({ to, cc, subject, body, inReplyTo }), "utf8")) };
    if (threadId) message.threadId = threadId;
    const res = await this.auth.request(`${BASE}/drafts`, { method: "POST", body: { message } });
    return { draftId: res.id, messageId: res.message && res.message.id };
  }

  /** Supprime un brouillon (rien n'est envoyé). Un brouillon déjà absent (404) n'est pas une erreur. */
  async deleteDraft(id) {
    try { await this.auth.request(`${BASE}/drafts/${encodeURIComponent(id)}`, { method: "DELETE" }); }
    catch (e) { if (e && e.status === 404) return; throw e; }
  }
}

module.exports = { Gmail, parseAddresses, decodeWord, normalizeThread, countMessages, hasExternalReply, replySubject, threadIdFromLink, draftLink, buildMime, DEFAULT_QUERY };
