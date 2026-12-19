"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Gmail, threadIdFromLink, replySubject, countMessages, hasExternalReply, normalizeThread, draftLink } = require("../src/gmail");
const { createFakeGoogle } = require("./fake-google");

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const DOM = "remithollet" + ".fr";   // domaine de l'agence
const interne = (nom) => nom + "@" + DOM;
const msg = (id, t, from, labels = ["INBOX"], extra = {}) => ({
  id, internalDate: String(t), labelIds: labels, snippet: "",
  payload: { headers: [{ name: "From", value: from }, { name: "Subject", value: extra.subject || "Fissures cour" }, { name: "Message-ID", value: "<" + id + "@mail>" }, { name: "Date", value: "x" }] }
});
const rawThread = (id, msgs) => ({ id, messages: msgs });

test("threadIdFromLink : hexadécimal seul, fin d'URL, #all/, ?th= ; refus des jetons FMfcgz et du reste", () => {
  assert.equal(threadIdFromLink("18c2f0a9b3d4e5f6"), "18c2f0a9b3d4e5f6");
  assert.equal(threadIdFromLink("  18c2f0a9b3d4e5f6 "), "18c2f0a9b3d4e5f6");
  assert.equal(threadIdFromLink("https://mail.google.com/mail/u/0/#inbox/18c2f0a9b3d4e5f6"), "18c2f0a9b3d4e5f6");
  assert.equal(threadIdFromLink("https://mail.google.com/mail/u/0/#all/18c2f0a9b3d4e5f6"), "18c2f0a9b3d4e5f6");
  assert.equal(threadIdFromLink("https://mail.google.com/mail/u/0/?th=18c2f0a9b3d4e5f6&view=pt"), "18c2f0a9b3d4e5f6");
  assert.equal(threadIdFromLink("https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJWDsKmPq"), null);
  assert.equal(threadIdFromLink("FMfcgzQXJWDsKmPq"), null);
  assert.equal(threadIdFromLink("abc123"), null);
  assert.equal(threadIdFromLink(""), null);
  assert.equal(threadIdFromLink(null), null);
});

test("replySubject : ajoute « Re: » une seule fois", () => {
  assert.equal(replySubject("Fissures cour"), "Re: Fissures cour");
  assert.equal(replySubject("RE: Fissures cour"), "RE: Fissures cour");
  assert.equal(replySubject("re : x"), "re : x");
  assert.equal(replySubject(""), "Re:");
});

test("normalizeThread : messageId et labels", () => {
  const th = normalizeThread(rawThread("t1", [msg("m1", 1000, "Syndic <gestion@syndic.fr>", ["INBOX", "UNREAD"])]));
  assert.equal(th.messages[0].messageId, "<m1@mail>");
  assert.deepEqual(th.messages[0].labels, ["INBOX", "UNREAD"]);
});

test("getThread : format metadata avec les en-têtes demandés", async () => {
  const auth = createFakeGoogle([{ method: "GET", url: BASE + "/threads/t1", reply: rawThread("t1", [msg("m1", 1, "a@b.fr")]) }]);
  const th = await new Gmail({ auth }).getThread("t1");
  assert.equal(th.messages.length, 1);
  const u = auth.calls[0].url;
  assert.match(u, /format=metadata/);
  for (const h of ["From", "To", "Cc", "Subject", "Delivered-To", "Message-ID"]) assert.match(u, new RegExp("metadataHeaders=" + h + "(&|$)"));
});

test("createDraft avec threadId : raw décodable, In-Reply-To, References, corps, threadId", async () => {
  const auth = createFakeGoogle([{ method: "POST", url: BASE + "/drafts", reply: { id: "d1", message: { id: "mm1" } } }]);
  const res = await new Gmail({ auth }).createDraft({
    to: ["gestion@syndic.fr"], cc: ["copie@syndic.fr"], subject: "Re: Rendez-vous — é", body: "Bonjour,\nÀ bientôt", threadId: "t1", inReplyTo: "<id@mail>"
  });
  assert.deepEqual(res, { draftId: "d1", messageId: "mm1" });
  const body = auth.calls[0].body;
  assert.equal(body.message.threadId, "t1");
  const mime = Buffer.from(body.message.raw, "base64url").toString("utf8");
  assert.match(mime, /^To: gestion@syndic\.fr\r$/m);
  assert.match(mime, /^Cc: copie@syndic\.fr\r$/m);
  assert.doesNotMatch(mime, /^From:/m);
  assert.match(mime, /^In-Reply-To: <id@mail>\r$/m);
  assert.match(mime, /^References: <id@mail>\r$/m);
  assert.match(mime, /^Subject: =\?UTF-8\?B\?/m);
  assert.match(mime, /Content-Type: text\/plain; charset="?UTF-8"?/);
  const b64 = mime.split("\r\n\r\n")[1];
  assert.equal(Buffer.from(b64.replace(/\r\n/g, ""), "base64").toString("utf8"), "Bonjour,\r\nÀ bientôt");
});

test("createDraft sans fil : pas de threadId ni de In-Reply-To ; sujet ASCII non encodé", async () => {
  const auth = createFakeGoogle([{ method: "POST", url: BASE + "/drafts", reply: { id: "d2", message: { id: "mm2" } } }]);
  await new Gmail({ auth }).createDraft({ to: ["a@b.fr"], subject: "Rendez-vous", body: "x" });
  const b = auth.calls[0].body;
  assert.equal(b.message.threadId, undefined);
  const mime = Buffer.from(b.message.raw, "base64url").toString("utf8");
  assert.match(mime, /^Subject: Rendez-vous\r$/m);
  assert.doesNotMatch(mime, /In-Reply-To|References/);
});

test("draftLink", () => {
  assert.equal(draftLink("abc"), "https://mail.google.com/mail/u/0/#drafts?compose=abc");
});

test("countMessages / hasExternalReply : brouillons ignorés, réponse interne ignorée, externe détectée", () => {
  const base = [msg("m1", 1, "gestion@syndic.fr"), msg("m2", 2, interne("collegue"), ["SENT"]), msg("m3", 3, "gestion@syndic.fr")];
  const draft = msg("d", 4, interne("boite"), ["DRAFT"]);
  const int = msg("m4", 5, "Collègue <" + interne("collegue") + ">");
  const externe = msg("m5", 6, "gestion@syndic.fr");
  const th = (...l) => normalizeThread(rawThread("t", l));
  assert.equal(countMessages(th(...base)), 3);
  assert.equal(countMessages(th(...base, draft)), 3);
  assert.equal(hasExternalReply(th(...base, draft, int), 3), false);
  assert.equal(hasExternalReply(th(...base, draft, int, externe), 3), true);
  assert.equal(hasExternalReply(th(...base, draft), 3), false);
  assert.equal(hasExternalReply(th(...base, externe), 4), false);   // le message externe est déjà compté
  assert.equal(hasExternalReply(th(...base, int), 3, "autre.fr"), true);   // domaine personnalisé
});

test("recentThreads : requête par défaut, date du dernier message hors brouillon", async () => {
  const auth = createFakeGoogle([
    { method: "GET", url: BASE + "/threads?", reply: { threads: [{ id: "t1" }, { id: "t2" }] } },
    { method: "GET", url: BASE + "/threads/t1", reply: rawThread("t1", [msg("a", 1000, "Syndic X <x@syndic.fr>"), msg("b", 2000, "y@z.fr"), msg("c", 9000, interne("boite"), ["DRAFT"])]) },
    { method: "GET", url: BASE + "/threads/t2", reply: rawThread("t2", [msg("d", 5000, "q@w.fr", ["INBOX"], { subject: "Autre" })]) }
  ]);
  const list = await new Gmail({ auth }).recentThreads({});
  assert.match(auth.calls[0].url, /maxResults=20/);
  assert.equal(decodeURIComponent(auth.calls[0].url.split("q=")[1]), 'label:"Rdv/Visio à fixer" newer_than:30d');
  assert.equal(list.length, 2);
  assert.equal(list[0].id, "t1");
  assert.equal(list[0].objet, "Fissures cour");
  assert.equal(list[0].from, "y@z.fr");   // expéditeur du dernier message hors brouillon
  assert.equal(list[0].date.getTime(), 2000);
  assert.equal(list[1].objet, "Autre");
});

test("recentThreads : q personnalisée, aucun résultat", async () => {
  const auth = createFakeGoogle([{ method: "GET", url: BASE + "/threads?", reply: {} }]);
  assert.deepEqual(await new Gmail({ auth }).recentThreads({ q: "from:x" }), []);
  assert.match(auth.calls[0].url, /q=from%3Ax/);
});

test("deleteDraft : DELETE /drafts/<id> ; 404 toléré, autre erreur remontée", async () => {
  const auth = createFakeGoogle([{ method: "DELETE", url: BASE + "/drafts/dr1", reply: null }]);
  await new Gmail({ auth }).deleteDraft("dr1");
  assert.equal(auth.calls[0].method, "DELETE");
  assert.equal(auth.calls[0].url, BASE + "/drafts/dr1");
  const a404 = createFakeGoogle([{ method: "DELETE", url: BASE + "/drafts/", reply: Object.assign(new Error("absent"), { status: 404 }) }]);
  await new Gmail({ auth: a404 }).deleteDraft("x");
  const a500 = createFakeGoogle([{ method: "DELETE", url: BASE + "/drafts/", reply: Object.assign(new Error("panne"), { status: 500 }) }]);
  await assert.rejects(() => new Gmail({ auth: a500 }).deleteDraft("x"), (e) => e.status === 500);
});
