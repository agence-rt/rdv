"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { GoogleAuth, AuthError, SCOPES } = require("../src/google");

const fakeVault = (init = {}) => { const m = new Map(Object.entries(init)); return { get: (k) => m.get(k) || null, set: (k, v) => m.set(k, v), remove: (k) => m.delete(k) }; };
const idToken = (p) => "h." + Buffer.from(JSON.stringify(p)).toString("base64url") + ".s";
const jsonRes = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

/** Connexion complète : le « navigateur » rappelle le serveur local ; Google accorde `granted`. */
function makeAuth(granted, email = "a@remithollet.fr") {
  const seen = {};
  const auth = new GoogleAuth({
    clientId: "cid", clientSecret: "sec", allowedDomain: "remithollet.fr", vault: fakeVault(),
    openExternal: async (url) => {
      seen.url = new URL(url);
      const cb = new URL(seen.url.searchParams.get("redirect_uri"));
      cb.searchParams.set("code", "abc"); cb.searchParams.set("state", seen.url.searchParams.get("state"));
      setImmediate(() => fetch(cb).catch(() => {}));
    },
    fetchImpl: async () => jsonRes(200, {
      access_token: "at", refresh_token: "rt", expires_in: 3600, scope: granted.join(" "),
      id_token: idToken({ email, email_verified: true, name: "A" })
    })
  });
  return { auth, seen };
}

test("SCOPES : liste exacte", () => {
  assert.deepStrictEqual(SCOPES, ["openid", "email", "profile", "https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/calendar.events"]);
});

test("signIn demande gmail.modify et calendar.events", async () => {
  const { auth, seen } = makeAuth(SCOPES);
  await auth.signIn();
  const scope = seen.url.searchParams.get("scope");
  assert.ok(scope.includes("gmail.modify"));
  assert.ok(scope.includes("calendar.events"));
});

test("jeton accordé sans calendar.events → AuthError scope", async () => {
  const { auth } = makeAuth(SCOPES.filter((s) => !s.includes("calendar")));
  await assert.rejects(auth.signIn(), (e) => e instanceof AuthError && e.code === "scope" && /TOUS|toutes/i.test(e.message) && /AGOA RDV|cochez/i.test(e.message));
  assert.strictEqual(auth.signedIn(), false);
});

test("jeton accordé sans gmail.modify → AuthError scope", async () => {
  const { auth } = makeAuth(SCOPES.filter((s) => !s.includes("gmail")));
  await assert.rejects(auth.signIn(), (e) => e.code === "scope");
  assert.strictEqual(auth.signedIn(), false);
});

function authWith(responses) {
  const calls = [];
  const auth = new GoogleAuth({
    clientId: "c", clientSecret: "s", allowedDomain: "remithollet.fr",
    vault: fakeVault({ google_refresh: "rt", google_profile: "{\"email\":\"a@remithollet.fr\"}" }),
    openExternal: async () => {},
    fetchImpl: async (url, opts) => {
      if (String(url).includes("oauth2.googleapis.com/token")) return jsonRes(200, { access_token: "at", expires_in: 3600 });
      calls.push({ url, opts }); return responses.shift();
    }
  });
  return { auth, calls };
}

test("request : ajoute le jeton et renvoie le JSON", async () => {
  const { auth, calls } = authWith([jsonRes(200, { ok: 1 })]);
  assert.deepStrictEqual(await auth.request("https://x/y", { method: "POST", body: { a: 1 } }), { ok: 1 });
  assert.strictEqual(calls[0].opts.headers.Authorization, "Bearer at");
  assert.strictEqual(calls[0].opts.body, "{\"a\":1}");
});

test("request : 204 → null", async () => {
  const { auth } = authWith([{ status: 204, ok: true, json: async () => { throw new Error("vide"); } }]);
  assert.strictEqual(await auth.request("https://x/y", { method: "DELETE" }), null);
});

test("request : 401 → needs_reauth", async () => {
  const { auth } = authWith([jsonRes(401, {})]);
  await assert.rejects(auth.request("https://x/y"), (e) => e instanceof AuthError && e.code === "needs_reauth");
});

test("request : 403 droit manquant → needs_reauth et session oubliée", async () => {
  const { auth } = authWith([jsonRes(403, { error: { message: "Request had insufficient authentication scopes." } })]);
  await assert.rejects(auth.request("https://x/y"), (e) => e.code === "needs_reauth");
  assert.strictEqual(auth.signedIn(), false);
});

test("request : autre erreur → AuthError google avec le message de l'API", async () => {
  const { auth } = authWith([jsonRes(404, { error: { message: "introuvable" } })]);
  await assert.rejects(auth.request("https://x/y"), (e) => e.code === "google" && /introuvable/.test(e.message));
});

test("request : 403 d'un autre type (un agenda sans accès) ne fait pas oublier la session", async () => {
  const { auth } = authWith([jsonRes(403, { error: { message: "The caller does not have sufficient permissions", errors: [{ reason: "forbidden" }] } })]);
  await assert.rejects(auth.request("https://x/y"), (e) => e.code === "google" && e.status === 403);
  assert.strictEqual(auth.signedIn(), true);
});

test("request : 403 insufficientPermissions / ACCESS_TOKEN_SCOPE_INSUFFICIENT → session oubliée", async () => {
  for (const body of [{ error: { errors: [{ reason: "insufficientPermissions" }] } }, { error: { status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }]) {
    const { auth } = authWith([jsonRes(403, body)]);
    await assert.rejects(auth.request("https://x/y"), (e) => e.code === "needs_reauth");
    assert.strictEqual(auth.signedIn(), false);
  }
});

test("request : 429 → erreur avec status 429", async () => {
  const { auth } = authWith([jsonRes(429, { error: { message: "quota" } })]);
  await assert.rejects(auth.request("https://x/y"), (e) => e.status === 429);
});

test("signIn : compte hors @remithollet.fr refusé (domain)", async () => {
  const { auth } = makeAuth(SCOPES, "x@gmail.com");
  await assert.rejects(auth.signIn(), (e) => e.code === "domain");
  assert.strictEqual(auth.signedIn(), false);
});
