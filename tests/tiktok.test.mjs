// TikTok OAuth integration tests. Run: node --test tests/tiktok.test.mjs
// Uses a real SQLite engine (node:sqlite) behind a tiny D1-compatible adapter so the actual SQL runs,
// and a mocked global fetch standing in for TikTok. No network access, no real credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";
import { encryptToken, decryptToken, b64urlEncode, tiktokConfig, userInfoFields } from "../worker/tiktok.js";

const ORIGIN = "https://gw.example";
const GITHUB_ORIGIN = "https://aalalsawd-oss.github.io";

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("CREATE TABLE activity_log (id TEXT PRIMARY KEY, owner_email TEXT, entity_type TEXT, entity_id TEXT, action TEXT, details_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  sqlite.exec(readFileSync(new URL("../worker/migrations/0004_tiktok_oauth.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../worker/migrations/0005_tiktok_analytics.sql", import.meta.url), "utf8"));
  const db = {
    sqlite,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() { return sqlite.prepare(sql).get(...args) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; }
      };
      return stmt;
    }
  };
  return db;
}

const KEY = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
function makeEnv(db, extra = {}) {
  return {
    ALLOWED_EMAIL: "owner@example.com", ALLOWED_ORIGIN: GITHUB_ORIGIN, TREDO_DB: db,
    TIKTOK_CLIENT_KEY: "ck_test", TIKTOK_CLIENT_SECRET: "cs_test_secret",
    TIKTOK_REDIRECT_URI: ORIGIN + "/v1/tiktok/public/callback", TIKTOK_TOKEN_ENC_KEY: KEY, ...extra
  };
}
const adminCtx = { access: { getIdentity: async () => ({ email: "owner@example.com" }) } };
const noCtx = {};

// ---- TikTok mock ----
function mockTikTok(handlers = {}) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const body = init.body ? String(init.body) : "";
    calls.push({ url, method: init.method || "GET", body, headers: init.headers || {} });
    const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://open.tiktokapis.com/v2/oauth/token/")) {
      const p = new URLSearchParams(body);
      if (p.get("grant_type") === "authorization_code") return (handlers.token || (() => reply({ access_token: "act.ACCESS1", expires_in: 86400, open_id: "open-1", refresh_token: "rft.REFRESH1", refresh_expires_in: 31536000, scope: "user.info.basic,video.list", token_type: "Bearer" })))(p);
      return (handlers.refresh || (() => reply({ access_token: "act.ACCESS2", expires_in: 86400, refresh_token: "rft.REFRESH2", refresh_expires_in: 31536000, open_id: "open-1", scope: "user.info.basic,video.list" })))(p);
    }
    if (url.startsWith("https://open.tiktokapis.com/v2/oauth/revoke/")) return (handlers.revoke || (() => reply({})))();
    if (url.startsWith("https://open.tiktokapis.com/v2/user/info/")) return (handlers.user || (() => reply({ data: { user: { open_id: "open-1", display_name: "Hamza Test", avatar_url: "https://img/a.jpg" } }, error: { code: "ok", message: "" } })))(url);
    if (url.startsWith("https://open.tiktokapis.com/v2/video/list/")) return (handlers.videos || (() => reply({ data: { videos: [{ id: "v1", title: "Gold zone", video_description: "d", duration: 20, view_count: 100, like_count: 9, comment_count: 2, share_count: 1, create_time: 1700000000, share_url: "https://tiktok.com/v1" }] }, error: { code: "ok", message: "" } })))();
    return reply({ error: "unexpected " + url }, 500);
  };
  return { calls, restore() { globalThis.fetch = real; } };
}

const call = (path, env, { method = "GET", body, ctx = adminCtx, headers = {} } = {}) =>
  worker.fetch(new Request(ORIGIN + path, { method, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)), headers: { Origin: GITHUB_ORIGIN, ...headers } }), env, ctx);
const nav = (path, env, headers = {}) => worker.fetch(new Request(ORIGIN + path, { method: "GET", headers, redirect: "manual" }), env, noCtx);

async function createInvite(env, payload = { label: "Hamza" }) {
  const res = await call("/v1/tiktok/invites", env, { method: "POST", body: payload });
  assert.equal(res.status, 201);
  return (await res.json()).invite;
}
async function runOAuth(env, inviteUrl) {
  const path = new URL(inviteUrl).pathname + new URL(inviteUrl).search;
  const start = await nav(path, env);
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("Location"));
  const state = location.searchParams.get("state");
  const cookie = start.headers.get("Set-Cookie").split(";")[0];
  const cb = await nav("/v1/tiktok/public/callback?code=AUTHCODE&state=" + state, env, { Cookie: cookie });
  return { start, location, state, cookie, cb };
}

test("token encryption round-trips, is randomized and rejects tampering/wrong key", async () => {
  const env = makeEnv(null);
  const a = await encryptToken(env, "act.secret");
  const b = await encryptToken(env, "act.secret");
  assert.notEqual(a, b);
  assert.ok(!a.includes("act.secret"));
  assert.equal(await decryptToken(env, a), "act.secret");
  await assert.rejects(() => decryptToken(env, a.slice(0, -2) + "AA"));
  await assert.rejects(() => decryptToken(makeEnv(null, { TIKTOK_TOKEN_ENC_KEY: b64urlEncode(crypto.getRandomValues(new Uint8Array(32))) }), a));
  await assert.rejects(() => encryptToken(makeEnv(null, { TIKTOK_TOKEN_ENC_KEY: "short" }), "x"));
});

test("config reports exactly which secrets are missing; scopes default to the minimal documented set", () => {
  const cfg = tiktokConfig({});
  assert.equal(cfg.ready, false);
  assert.deepEqual(cfg.missing, ["TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_SECRET", "TIKTOK_REDIRECT_URI", "TIKTOK_TOKEN_ENC_KEY"]);
  assert.deepEqual(cfg.scopes, ["user.info.basic", "video.list"]);
  assert.equal(tiktokConfig(makeEnv(null)).ready, true);
  assert.deepEqual(userInfoFields(["user.info.basic"]), ["open_id", "union_id", "avatar_url", "display_name"]);
  assert.ok(userInfoFields(["user.info.basic", "user.info.stats"]).includes("follower_count"));
  assert.ok(!userInfoFields(["user.info.basic"]).includes("username"));
});

test("admin routes reject other emails and anonymous callers; status never leaks secrets", async () => {
  const db = makeDb(); const env = makeEnv(db);
  const intruder = { access: { getIdentity: async () => ({ email: "intruder@example.com" }) } };
  assert.equal((await call("/v1/tiktok/accounts", env, { ctx: intruder })).status, 403);
  assert.equal((await call("/v1/tiktok/accounts", env, { ctx: noCtx })).status, 401);
  assert.equal((await call("/v1/tiktok/invites", env, { method: "POST", body: {}, ctx: intruder })).status, 403);
  const res = await call("/v1/tiktok/status", env);
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.ok(!text.includes("cs_test_secret") && !text.includes("ck_test"));
  assert.equal(JSON.parse(text).publishingReady, false);
  const unconfigured = await (await call("/v1/tiktok/status", makeEnv(db, { TIKTOK_CLIENT_SECRET: "" }))).json();
  assert.equal(unconfigured.oauthReady, false);
  assert.deepEqual(unconfigured.missing, ["TIKTOK_CLIENT_SECRET"]);
});

test("invite: link is returned once, only its hash is stored, and creation needs a configured server", async () => {
  const db = makeDb(); const env = makeEnv(db);
  const invite = await createInvite(env, { label: "  Hamza  ", days: 3 });
  assert.match(invite.url, /^https:\/\/gw\.example\/v1\/tiktok\/public\/start\?invite=[A-Za-z0-9_-]{43}$/);
  const token = new URL(invite.url).searchParams.get("invite");
  const row = db.sqlite.prepare("SELECT * FROM tiktok_invites").get();
  assert.equal(row.label, "Hamza");
  assert.notEqual(row.token_hash, token);
  assert.ok(!JSON.stringify(row).includes(token));
  const list = await (await call("/v1/tiktok/invites", env)).text();
  assert.ok(!list.includes(token));
  const res = await call("/v1/tiktok/invites", makeEnv(db, { TIKTOK_CLIENT_KEY: "" }), { method: "POST", body: {} });
  assert.equal(res.status, 503);
});

test("start: bad/unknown/expired/revoked invites are refused; valid one redirects to official TikTok authorize", async () => {
  const db = makeDb(); const env = makeEnv(db);
  assert.equal((await nav("/v1/tiktok/public/start?invite=nope", env)).status, 400);
  assert.equal((await nav("/v1/tiktok/public/start?invite=" + "A".repeat(43), env)).status, 410);
  const invite = await createInvite(env);
  const token = new URL(invite.url).searchParams.get("invite");
  db.sqlite.prepare("UPDATE tiktok_invites SET expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await nav("/v1/tiktok/public/start?invite=" + token, env)).status, 410);
  db.sqlite.prepare("UPDATE tiktok_invites SET expires_at = '2999-01-01T00:00:00.000Z', revoked_at = CURRENT_TIMESTAMP").run();
  assert.equal((await nav("/v1/tiktok/public/start?invite=" + token, env)).status, 410);
  db.sqlite.prepare("UPDATE tiktok_invites SET revoked_at = NULL").run();
  const ok = await nav("/v1/tiktok/public/start?invite=" + token, env);
  assert.equal(ok.status, 302);
  const loc = new URL(ok.headers.get("Location"));
  assert.equal(loc.origin + loc.pathname, "https://www.tiktok.com/v2/auth/authorize/");
  assert.equal(loc.searchParams.get("client_key"), "ck_test");
  assert.equal(loc.searchParams.get("scope"), "user.info.basic,video.list");
  assert.equal(loc.searchParams.get("response_type"), "code");
  assert.equal(loc.searchParams.get("redirect_uri"), ORIGIN + "/v1/tiktok/public/callback");
  assert.ok(!loc.toString().includes("cs_test_secret"));
  const cookie = ok.headers.get("Set-Cookie");
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Lax/);
  assert.ok(cookie.includes(loc.searchParams.get("state")));
  assert.equal((await nav("/v1/tiktok/public/start?invite=" + token, makeEnv(db, { TIKTOK_CLIENT_SECRET: "" }))).status, 503);
});

test("full connect flow: account saved, tokens encrypted, never exposed, invite & state are single-use", async () => {
  const db = makeDb(); const env = makeEnv(db); const tt = mockTikTok();
  try {
    const invite = await createInvite(env);
    const { cb, state, cookie } = await runOAuth(env, invite.url);
    assert.equal(cb.status, 200);
    assert.match(await cb.text(), /تم ربط الحساب بنجاح/);
    const tokenCall = tt.calls.find(c => c.url.includes("/oauth/token/"));
    const form = new URLSearchParams(tokenCall.body);
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("code"), "AUTHCODE");
    assert.equal(form.get("client_secret"), "cs_test_secret");
    assert.equal(form.get("redirect_uri"), ORIGIN + "/v1/tiktok/public/callback");

    const row = db.sqlite.prepare("SELECT * FROM tiktok_accounts").get();
    assert.equal(row.open_id, "open-1"); assert.equal(row.display_name, "Hamza Test"); assert.equal(row.label, "Hamza");
    assert.equal(row.status, "connected"); assert.equal(row.scopes, "user.info.basic,video.list");
    assert.ok(row.access_token_enc.startsWith("v1.") && !row.access_token_enc.includes("ACCESS1"));
    assert.equal(await decryptToken(env, row.access_token_enc), "act.ACCESS1");
    assert.equal(await decryptToken(env, row.refresh_token_enc), "rft.REFRESH1");
    assert.ok(db.sqlite.prepare("SELECT used_at FROM tiktok_invites").get().used_at);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM activity_log WHERE action='tiktok_connected'").get().n, 1);

    const listText = await (await call("/v1/tiktok/accounts", env)).text();
    assert.ok(!/ACCESS1|REFRESH1|access_token|refresh_token|v1\./.test(listText), "tokens must never be returned");
    const accounts = JSON.parse(listText).accounts;
    assert.equal(accounts.length, 1); assert.equal(accounts[0].display_name, "Hamza Test"); assert.equal(accounts[0].status, "connected");

    // replay of the same callback and reuse of the invite both fail
    const replay = await nav("/v1/tiktok/public/callback?code=AUTHCODE&state=" + state, env, { Cookie: cookie });
    assert.equal(replay.status, 400);
    const reuse = await nav(new URL(invite.url).pathname + new URL(invite.url).search, env);
    assert.equal(reuse.status, 410);
  } finally { tt.restore(); }
});

test("callback refuses a missing/mismatched state cookie (login CSRF) and TikTok errors/denials", async () => {
  const db = makeDb(); const env = makeEnv(db); const tt = mockTikTok();
  try {
    const invite = await createInvite(env);
    const { state, cookie } = await (async () => {
      const path = new URL(invite.url).pathname + new URL(invite.url).search;
      const s = await nav(path, env);
      return { state: new URL(s.headers.get("Location")).searchParams.get("state"), cookie: s.headers.get("Set-Cookie").split(";")[0] };
    })();
    assert.equal((await nav("/v1/tiktok/public/callback?code=X&state=" + state, env)).status, 400);
    assert.equal((await nav("/v1/tiktok/public/callback?code=X&state=" + state, env, { Cookie: "tredo_tt_state=other" })).status, 400);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_accounts").get().n, 0);
    assert.equal(tt.calls.length, 0, "no TikTok call before state is validated");
    // user denies on TikTok
    const denied = await nav("/v1/tiktok/public/callback?error=access_denied&state=" + state, env, { Cookie: cookie });
    assert.match(await denied.text(), /لم يتم الربط/);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_accounts").get().n, 0);
    // token exchange rejected by TikTok
    tt.restore();
    const tt2 = mockTikTok({ token: () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "bad code" }), { status: 400 }) });
    try {
      const inv2 = await createInvite(env);
      const r = await runOAuth(env, inv2.url);
      assert.equal(r.cb.status, 502);
      assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_accounts").get().n, 0);
    } finally { tt2.restore(); }
  } finally { tt.restore(); }
});

test("multiple independent accounts can be connected; same TikTok account reconnects into one row", async () => {
  const db = makeDb(); const env = makeEnv(db);
  let tt = mockTikTok();
  try {
    await runOAuth(env, (await createInvite(env, { label: "Hamza" })).url);
    tt.restore();
    tt = mockTikTok({ token: () => new Response(JSON.stringify({ access_token: "act.B", expires_in: 86400, open_id: "open-2", refresh_token: "rft.B", refresh_expires_in: 100, scope: "user.info.basic,video.list" })), user: () => new Response(JSON.stringify({ data: { user: { open_id: "open-2", display_name: "Second" } }, error: { code: "ok" } })) });
    await runOAuth(env, (await createInvite(env, { label: "Promoter 2" })).url);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_accounts").get().n, 2);
    await runOAuth(env, (await createInvite(env, { label: "" })).url);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_accounts").get().n, 2, "same open_id updates the existing row");
    assert.equal(db.sqlite.prepare("SELECT label FROM tiktok_accounts WHERE open_id='open-2'").get().label, "Promoter 2", "empty label keeps the old one");
  } finally { tt.restore(); }
});

test("reconnect: matching account is refreshed; a different TikTok account is refused and its token revoked", async () => {
  const db = makeDb(); const env = makeEnv(db);
  let tt = mockTikTok();
  try {
    await runOAuth(env, (await createInvite(env)).url);
    const id = db.sqlite.prepare("SELECT id FROM tiktok_accounts").get().id;
    assert.equal((await call("/v1/tiktok/invites", env, { method: "POST", body: { reconnect_account_id: "missing" } })).status, 404);
    await call("/v1/tiktok/accounts/" + id + "/disconnect", env, { method: "POST", body: {} });
    // right account
    const ok = await runOAuth(env, (await createInvite(env, { reconnect_account_id: id })).url);
    assert.equal(ok.cb.status, 200);
    assert.equal(db.sqlite.prepare("SELECT status FROM tiktok_accounts WHERE id=?").get(id).status, "connected");
    tt.restore();
    // wrong account
    tt = mockTikTok({ token: () => new Response(JSON.stringify({ access_token: "act.OTHER", expires_in: 1, open_id: "someone-else", refresh_token: "r", scope: "user.info.basic" })) });
    const bad = await runOAuth(env, (await createInvite(env, { reconnect_account_id: id })).url);
    assert.equal(bad.cb.status, 409);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_accounts").get().n, 1);
    assert.ok(tt.calls.some(c => c.url.includes("/oauth/revoke/")), "unexpected account token is revoked");
  } finally { tt.restore(); }
});

test("sync: refreshes an expiring token, stores profile + videos, never returns tokens", async () => {
  const db = makeDb(); const env = makeEnv(db);
  let tt = mockTikTok();
  try {
    await runOAuth(env, (await createInvite(env)).url);
    const id = db.sqlite.prepare("SELECT id FROM tiktok_accounts").get().id;
    db.sqlite.prepare("UPDATE tiktok_accounts SET access_expires_at = '2000-01-01T00:00:00.000Z'").run();
    tt.calls.length = 0;
    const res = await call("/v1/tiktok/accounts/" + id + "/sync", env, { method: "POST", body: "{}" });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!/ACCESS|REFRESH/.test(text));
    const out = JSON.parse(text);
    assert.equal(out.profile, true); assert.equal(out.videos, 1);
    const refreshCall = tt.calls.find(c => c.url.includes("/oauth/token/"));
    assert.equal(new URLSearchParams(refreshCall.body).get("grant_type"), "refresh_token");
    assert.equal(new URLSearchParams(refreshCall.body).get("refresh_token"), "rft.REFRESH1");
    const videoCall = tt.calls.find(c => c.url.includes("/video/list/"));
    assert.equal(videoCall.headers.Authorization, "Bearer act.ACCESS2");
    const row = db.sqlite.prepare("SELECT * FROM tiktok_accounts").get();
    assert.equal(await decryptToken(env, row.access_token_enc), "act.ACCESS2");
    assert.equal(await decryptToken(env, row.refresh_token_enc), "rft.REFRESH2", "rotated refresh token is saved");
    const vids = await (await call("/v1/tiktok/accounts/" + id + "/videos", env)).json();
    assert.equal(vids.videos.length, 1); assert.equal(vids.videos[0].view_count, 100);
    assert.equal((await call("/v1/tiktok/accounts/nope/videos", env)).status, 404);
  } finally { tt.restore(); }
});

test("sync: a failed refresh marks the account expired (needs reconnect) instead of pretending success", async () => {
  const db = makeDb(); const env = makeEnv(db);
  let tt = mockTikTok();
  try {
    await runOAuth(env, (await createInvite(env)).url);
    const id = db.sqlite.prepare("SELECT id FROM tiktok_accounts").get().id;
    db.sqlite.prepare("UPDATE tiktok_accounts SET access_expires_at = '2000-01-01T00:00:00.000Z'").run();
    tt.restore();
    tt = mockTikTok({ refresh: () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }) });
    const res = await call("/v1/tiktok/accounts/" + id + "/sync", env, { method: "POST", body: "{}" });
    assert.equal(res.status, 401);
    assert.equal(db.sqlite.prepare("SELECT status FROM tiktok_accounts").get().status, "expired");
    assert.equal((await call("/v1/tiktok/accounts/missing/sync", env, { method: "POST", body: "{}" })).status, 404);
  } finally { tt.restore(); }
});

test("disconnect revokes at TikTok and wipes stored tokens; remove only works after disconnect", async () => {
  const db = makeDb(); const env = makeEnv(db);
  let tt = mockTikTok();
  try {
    await runOAuth(env, (await createInvite(env)).url);
    const id = db.sqlite.prepare("SELECT id FROM tiktok_accounts").get().id;
    assert.equal((await call("/v1/tiktok/accounts/" + id + "/remove", env, { method: "POST", body: "{}" })).status, 409);
    const res = await call("/v1/tiktok/accounts/" + id + "/disconnect", env, { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).revoked_at_tiktok, true);
    const revoke = tt.calls.find(c => c.url.includes("/oauth/revoke/"));
    assert.equal(new URLSearchParams(revoke.body).get("token"), "act.ACCESS1");
    const row = db.sqlite.prepare("SELECT * FROM tiktok_accounts").get();
    assert.equal(row.status, "disconnected"); assert.equal(row.access_token_enc, null); assert.equal(row.refresh_token_enc, null);
    assert.equal((await call("/v1/tiktok/accounts/" + id + "/sync", env, { method: "POST", body: "{}" })).status, 409);
    assert.equal((await call("/v1/tiktok/accounts/" + id + "/remove", env, { method: "POST", body: "{}" })).status, 200);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_accounts").get().n, 0);
    assert.equal((await call("/v1/tiktok/accounts/" + id + "/disconnect", env, { method: "POST", body: "{}" })).status, 404);
  } finally { tt.restore(); }
});

test("a revoked invite cannot be used; unrelated studio routes still reach the old handlers", async () => {
  const db = makeDb(); const env = makeEnv(db);
  const invite = await createInvite(env);
  const revoke = await call("/v1/tiktok/invites/" + invite.id + "/revoke", env, { method: "POST", body: "{}" });
  assert.equal(revoke.status, 200);
  assert.equal((await nav(new URL(invite.url).pathname + new URL(invite.url).search, env)).status, 410);
  assert.equal((await call("/v1/tiktok/invites/" + invite.id + "/revoke", env, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await call("/v1/tiktok/public/other", env, { ctx: noCtx })).status, 404);
  assert.equal((await call("/v1/studio/nothing", env)).status, 404);
});
