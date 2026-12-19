"use strict";
/* Faux GoogleAuth pour les tests : request() enregistre les appels et répond selon des routes (méthode + début d'URL).
   Réutilisable par les tâches Agenda, Gmail et services.
   routes : [{ method?: "GET"|…, url: string (préfixe) | RegExp, reply: valeur | (call) => valeur | Error }]
   Une Error (ou une fonction qui en renvoie/lève une) est levée ; sans route, la requête lève une erreur explicite. */

function createFakeGoogle(routes = []) {
  const calls = [];
  const auth = {
    calls,
    routes,
    /** Ajoute une route (prioritaire sur les précédentes). */
    on(method, url, reply) { routes.unshift({ method, url, reply }); return auth; },
    async request(url, { method = "GET", headers = {}, body } = {}) {
      const call = { url, method, headers, body: typeof body === "string" ? safeJson(body) : body };
      calls.push(call);
      const route = routes.find((r) => (!r.method || r.method === method) && (r.url instanceof RegExp ? r.url.test(url) : url.startsWith(r.url)));
      if (!route) throw new Error("fake-google : aucune route pour " + method + " " + url);
      let rep = typeof route.reply === "function" ? route.reply(call) : route.reply;
      if (rep && typeof rep.then === "function") rep = await rep;
      if (rep instanceof Error) throw rep;
      return rep === undefined ? null : rep;
    }
  };
  return auth;
}

function safeJson(s) { try { return JSON.parse(s); } catch { return s; } }

module.exports = { createFakeGoogle };
