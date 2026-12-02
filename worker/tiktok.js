// TREDO Control: official TikTok Login Kit (OAuth v2) + Display API integration.
//
// Security rules implemented here:
//  - Only the official TikTok OAuth flow is used. Passwords are never requested or stored.
//  - Access/refresh tokens are encrypted (AES-GCM) with the Worker secret TIKTOK_TOKEN_ENC_KEY
//    before they reach D1, and no route ever returns them.
//  - `state` is random, single-use, stored hashed, expires in 10 minutes and is bound to the
//    browser through an HttpOnly cookie (login-CSRF protection).
//  - Connect links are one-time invites created by the admin (ALLOWED_EMAIL behind Cloudflare Access).
//  - Nothing is published to TikTok: the Content Posting API is intentionally NOT implemented.
//
// Public routes (need a Cloudflare Access *bypass* for exactly this path prefix, see docs):
//    GET /v1/tiktok/public/start?invite=...      GET /v1/tiktok/public/callback
// Admin routes (Cloudflare Access identity must equal ALLOWED_EMAIL):
//    GET  /v1/tiktok/status | /accounts | /invites | /accounts/:id/videos
//    POST /v1/tiktok/invites | /invites/:id/revoke | /accounts/:id/{sync,disconnect,remove}

import { buildAccountReport, compareAccounts, goalProgress, aiContext, analyzeComments, normalizeComment, COMMENT_LIMITS, PERIODS, GOAL_METRICS } from "./tiktok-analytics.js";

const TOKEN_URL = "https://open.tiktokapis.com/v2/oauth/token/";
const REVOKE_URL = "https://open.tiktokapis.com/v2/oauth/revoke/";
const AUTHORIZE_URL = "https://www.tiktok.com/v2/auth/authorize/";
const USER_INFO_URL = "https://open.tiktokapis.com/v2/user/info/";
const VIDEO_LIST_URL = "https://open.tiktokapis.com/v2/video/list/";
const DEFAULT_SCOPES = "user.info.basic,video.list";
const STATE_COOKIE = "tredo_tt_state";
const STATE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15000;

const enc = new TextEncoder();
const dec = new TextDecoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
  });
}
function safeError(message, status = 400) { return json({ error: { message } }, status); }
function withCors(response, cors) {
  const h = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors || {})) h.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- crypto helpers ----------
export function b64urlEncode(bytes) {
  let s = ""; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64urlDecode(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(b64); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function randomToken(bytes = 32) { return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes))); }
async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function encryptionKey(env) {
  const secret = String(env.TIKTOK_TOKEN_ENC_KEY || "").trim();
  if (secret.length < 32) throw new Error("TIKTOK_TOKEN_ENC_KEY must be at least 32 random characters.");
  // Any long random string works: the AES-256 key is its SHA-256 digest.
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(secret)));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptToken(env, plaintext) {
  const key = await encryptionKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext)));
  return "v1." + b64urlEncode(iv) + "." + b64urlEncode(ct);
}
export async function decryptToken(env, stored) {
  const [version, iv, ct] = String(stored || "").split(".");
  if (version !== "v1" || !iv || !ct) throw new Error("Unsupported token format.");
  const key = await encryptionKey(env);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64urlDecode(iv) }, key, b64urlDecode(ct));
  return dec.decode(pt);
}

// ---------- config ----------
export function tiktokConfig(env) {
  const scopes = String(env.TIKTOK_SCOPES || DEFAULT_SCOPES).split(",").map(s => s.trim()).filter(Boolean);
  const encKeyOk = String(env.TIKTOK_TOKEN_ENC_KEY || "").trim().length >= 32;
  const missing = [
    ...(!env.TIKTOK_CLIENT_KEY ? ["TIKTOK_CLIENT_KEY"] : []),
    ...(!env.TIKTOK_CLIENT_SECRET ? ["TIKTOK_CLIENT_SECRET"] : []),
    ...(!env.TIKTOK_REDIRECT_URI ? ["TIKTOK_REDIRECT_URI"] : []),
    ...(!encKeyOk ? ["TIKTOK_TOKEN_ENC_KEY"] : [])
  ];
  return {
    clientKey: String(env.TIKTOK_CLIENT_KEY || "").trim(), clientSecret: String(env.TIKTOK_CLIENT_SECRET || "").trim(),
    redirectUri: String(env.TIKTOK_REDIRECT_URI || "").trim(), scopes, missing, ready: missing.length === 0
  };
}

// ---------- TikTok HTTP ----------
async function tiktokFetch(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  let body = null; try { body = await res.json(); } catch { body = null; }
  return { res, body };
}
function tokenForm(params) {
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cache-control": "no-cache" }, body: new URLSearchParams(params).toString() };
}
async function exchangeCode(cfg, code) {
  const { res, body } = await tiktokFetch(TOKEN_URL, tokenForm({
    client_key: cfg.clientKey, client_secret: cfg.clientSecret, code, grant_type: "authorization_code", redirect_uri: cfg.redirectUri
  }));
  if (!res.ok || !body || body.error || !body.access_token || !body.open_id) {
    const err = new Error(body?.error_description || body?.error || "Token exchange failed."); err.code = body?.error || "token_exchange_failed"; throw err;
  }
  return body;
}
async function refreshTokens(cfg, refreshToken) {
  const { res, body } = await tiktokFetch(TOKEN_URL, tokenForm({
    client_key: cfg.clientKey, client_secret: cfg.clientSecret, grant_type: "refresh_token", refresh_token: refreshToken
  }));
  if (!res.ok || !body || body.error || !body.access_token) {
    const err = new Error(body?.error_description || body?.error || "Token refresh failed."); err.code = body?.error || "refresh_failed"; throw err;
  }
  return body;
}
async function revokeToken(cfg, token) {
  try {
    const { res, body } = await tiktokFetch(REVOKE_URL, tokenForm({ client_key: cfg.clientKey, client_secret: cfg.clientSecret, token }));
    return res.ok && !body?.error;
  } catch { return false; }
}
export function userInfoFields(scopeList) {
  const s = new Set(scopeList);
  const f = [];
  if (s.has("user.info.basic")) f.push("open_id", "union_id", "avatar_url", "display_name");
  if (s.has("user.info.profile")) f.push("username", "bio_description", "is_verified");
  if (s.has("user.info.stats")) f.push("follower_count", "following_count", "likes_count", "video_count");
  return f;
}
async function fetchUserInfo(accessToken, scopeList) {
  const fields = userInfoFields(scopeList);
  if (!fields.length) return null;
  const { res, body } = await tiktokFetch(USER_INFO_URL + "?fields=" + fields.join(","), { headers: { Authorization: "Bearer " + accessToken } });
  if (!res.ok || (body?.error?.code && body.error.code !== "ok")) {
    const err = new Error(body?.error?.message || "User info request failed."); err.code = body?.error?.code || "user_info_failed"; throw err;
  }
  return body?.data?.user || null;
}
async function fetchVideos(accessToken, maxPages = 5) {
  const fields = "id,title,video_description,duration,cover_image_url,share_url,view_count,like_count,comment_count,share_count,create_time";
  const out = [];
  let cursor = null;
  for (let page = 0; page < maxPages; page++) {
    const { res, body } = await tiktokFetch(VIDEO_LIST_URL + "?fields=" + fields, {
      method: "POST", headers: { Authorization: "Bearer " + accessToken, "content-type": "application/json" },
      body: JSON.stringify(cursor ? { max_count: 20, cursor } : { max_count: 20 })
    });
    if (!res.ok || (body?.error?.code && body.error.code !== "ok")) {
      if (page > 0) break; // keep what we already have
      const err = new Error(body?.error?.message || "Video list request failed."); err.code = body?.error?.code || "video_list_failed"; throw err;
    }
    out.push(...(body?.data?.videos || []));
    if (!body?.data?.has_more || !body?.data?.cursor) break;
    cursor = body.data.cursor;
  }
  return out;
}

const isoIn = seconds => new Date(Date.now() + Math.max(0, Number(seconds) || 0) * 1000).toISOString();
const intOrNull = v => (Number.isFinite(Number(v)) && v !== null && v !== undefined ? Math.max(0, Math.floor(Number(v))) : null);
const PUBLIC_COLUMNS = "id, open_id, username, display_name, avatar_url, label, scopes, status, follower_count, following_count, likes_count, video_count, access_expires_at, refresh_expires_at, last_synced_at, last_error, connected_at, disconnected_at";

// ---------- pages shown in the browser after OAuth ----------
function page(title, message, ok, status = 200, extraHeaders = {}) {
  const color = ok ? "#45c58b" : "#e87979";
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1220;color:#e7ecf4;font-family:Tahoma,Arial,sans-serif;line-height:1.8}main{max-width:460px;margin:20px;padding:28px;border:1px solid #293750;border-radius:18px;background:#121b2c;text-align:center}h1{font-size:21px;color:${color};margin:0 0 10px}p{color:#9eacc2;margin:6px 0}small{color:#6e7f99}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p><small>TREDO • يمكنك إغلاق هذه الصفحة الآن.</small></main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", ...extraHeaders } });
}
function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("="); if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}
const clearStateCookie = `${STATE_COOKIE}=; Max-Age=0; Path=/v1/tiktok/public; HttpOnly; Secure; SameSite=Lax`;

// ---------- public OAuth routes ----------
async function handleStart(request, env) {
  const cfg = tiktokConfig(env);
  if (!cfg.ready || !env.TREDO_DB) return page("الربط غير جاهز", "إعدادات TikTok لم تكتمل على الخادم بعد. تواصل مع إدارة TREDO.", false, 503);
  const token = new URL(request.url).searchParams.get("invite") || "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return page("رابط غير صالح", "رابط الربط غير صحيح. اطلب رابطاً جديداً من إدارة TREDO.", false, 400);
  const invite = await env.TREDO_DB.prepare("SELECT id, expires_at, used_at, revoked_at FROM tiktok_invites WHERE token_hash = ?").bind(await sha256Hex(token)).first();
  if (!invite || invite.used_at || invite.revoked_at || new Date(invite.expires_at).getTime() < Date.now()) {
    return page("الرابط منتهي", "هذا الرابط استُخدم أو انتهت صلاحيته. اطلب رابطاً جديداً من إدارة TREDO.", false, 410);
  }
  const state = randomToken(32);
  await env.TREDO_DB.prepare("INSERT INTO tiktok_oauth_states (state_hash, invite_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256Hex(state), invite.id, new Date(Date.now() + STATE_TTL_MS).toISOString()).run();
  const authorize = AUTHORIZE_URL + "?" + new URLSearchParams({
    client_key: cfg.clientKey, scope: cfg.scopes.join(","), response_type: "code", redirect_uri: cfg.redirectUri, state
  }).toString();
  return new Response(null, { status: 302, headers: {
    Location: authorize, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    "Set-Cookie": `${STATE_COOKIE}=${state}; Max-Age=600; Path=/v1/tiktok/public; HttpOnly; Secure; SameSite=Lax`
  } });
}

async function handleCallback(request, env) {
  const cfg = tiktokConfig(env);
  const url = new URL(request.url);
  const h = { "Set-Cookie": clearStateCookie };
  if (!cfg.ready || !env.TREDO_DB) return page("الربط غير جاهز", "إعدادات TikTok لم تكتمل على الخادم.", false, 503, h);
  const state = url.searchParams.get("state") || "";
  const cookie = readCookie(request, STATE_COOKIE);
  if (!state || !cookie || state !== cookie) return page("تعذر التحقق", "فشل التحقق الأمني من الطلب. ابدأ الربط من جديد بالرابط الأصلي.", false, 400, h);
  const stateHash = await sha256Hex(state);
  const claimed = await env.TREDO_DB.prepare("UPDATE tiktok_oauth_states SET used_at = CURRENT_TIMESTAMP WHERE state_hash = ? AND used_at IS NULL AND expires_at > ?")
    .bind(stateHash, new Date().toISOString()).run();
  if (!claimed.meta?.changes) return page("انتهت الجلسة", "انتهت صلاحية طلب الربط أو استُخدم سابقاً. ابدأ من جديد.", false, 400, h);
  const stateRow = await env.TREDO_DB.prepare("SELECT invite_id FROM tiktok_oauth_states WHERE state_hash = ?").bind(stateHash).first();
  const invite = stateRow ? await env.TREDO_DB.prepare("SELECT id, owner_email, label, reconnect_account_id, expires_at, used_at, revoked_at FROM tiktok_invites WHERE id = ?").bind(stateRow.invite_id).first() : null;
  if (!invite || invite.used_at || invite.revoked_at) return page("الرابط منتهي", "رابط الربط لم يعد صالحاً.", false, 410, h);

  if (url.searchParams.get("error")) {
    return page("لم يتم الربط", "تم إلغاء الربط أو رُفضت الصلاحيات من TikTok. يمكنك المحاولة مرة أخرى بنفس الرابط.", false, 200, h);
  }
  const code = url.searchParams.get("code") || "";
  if (!code) return page("تعذر الربط", "لم يصل رمز التفويض من TikTok.", false, 400, h);

  let tokens;
  try { tokens = await exchangeCode(cfg, code); }
  catch (e) { return page("تعذر الربط", "رفض TikTok طلب التفويض (" + esc(e.code || "error") + "). حاول مرة أخرى.", false, 502, h); }

  const granted = String(tokens.scope || "").split(",").map(s => s.trim()).filter(Boolean);
  let user = null;
  try { user = await fetchUserInfo(tokens.access_token, granted); } catch { user = null; }

  const owner = invite.owner_email;
  let accountId;
  if (invite.reconnect_account_id) {
    const target = await env.TREDO_DB.prepare("SELECT id, open_id FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(invite.reconnect_account_id, owner).first();
    if (!target || target.open_id !== tokens.open_id) {
      await revokeToken(cfg, tokens.access_token);
      return page("حساب مختلف", "الحساب الذي سجّلت به الدخول لا يطابق الحساب المطلوب إعادة ربطه. الرابط ما زال صالحاً، سجّل الدخول بالحساب الصحيح.", false, 409, h);
    }
    accountId = target.id;
  } else {
    const existing = await env.TREDO_DB.prepare("SELECT id FROM tiktok_accounts WHERE owner_email = ? AND open_id = ?").bind(owner, tokens.open_id).first();
    accountId = existing?.id || crypto.randomUUID();
  }

  const accessEnc = await encryptToken(env, tokens.access_token);
  const refreshEnc = tokens.refresh_token ? await encryptToken(env, tokens.refresh_token) : null;
  await env.TREDO_DB.prepare(
    "INSERT INTO tiktok_accounts (id, owner_email, open_id, union_id, username, display_name, avatar_url, label, scopes, status, follower_count, following_count, likes_count, video_count, access_token_enc, refresh_token_enc, access_expires_at, refresh_expires_at, last_synced_at, last_error, connected_at, disconnected_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'connected', ?, ?, ?, ?, ?, ?, ?, ?, ?, '', CURRENT_TIMESTAMP, NULL) " +
    "ON CONFLICT(owner_email, open_id) DO UPDATE SET union_id=excluded.union_id, username=CASE WHEN excluded.username<>'' THEN excluded.username ELSE tiktok_accounts.username END, " +
    "display_name=CASE WHEN excluded.display_name<>'' THEN excluded.display_name ELSE tiktok_accounts.display_name END, avatar_url=CASE WHEN excluded.avatar_url<>'' THEN excluded.avatar_url ELSE tiktok_accounts.avatar_url END, " +
    "label=CASE WHEN excluded.label<>'' THEN excluded.label ELSE tiktok_accounts.label END, scopes=excluded.scopes, status='connected', " +
    "follower_count=COALESCE(excluded.follower_count, tiktok_accounts.follower_count), following_count=COALESCE(excluded.following_count, tiktok_accounts.following_count), likes_count=COALESCE(excluded.likes_count, tiktok_accounts.likes_count), video_count=COALESCE(excluded.video_count, tiktok_accounts.video_count), " +
    "access_token_enc=excluded.access_token_enc, refresh_token_enc=excluded.refresh_token_enc, access_expires_at=excluded.access_expires_at, refresh_expires_at=excluded.refresh_expires_at, last_synced_at=excluded.last_synced_at, last_error='', connected_at=CURRENT_TIMESTAMP, disconnected_at=NULL, updated_at=CURRENT_TIMESTAMP"
  ).bind(
    accountId, owner, tokens.open_id, String(user?.union_id || "").slice(0, 120), String(user?.username || "").slice(0, 120), String(user?.display_name || "").slice(0, 200),
    String(user?.avatar_url || "").slice(0, 1000), String(invite.label || "").slice(0, 120), granted.join(","),
    intOrNull(user?.follower_count), intOrNull(user?.following_count), intOrNull(user?.likes_count), intOrNull(user?.video_count),
    accessEnc, refreshEnc, isoIn(tokens.expires_in), tokens.refresh_expires_in ? isoIn(tokens.refresh_expires_in) : null, user ? new Date().toISOString() : null
  ).run();
  await env.TREDO_DB.prepare("UPDATE tiktok_invites SET used_at = CURRENT_TIMESTAMP WHERE id = ?").bind(invite.id).run();
  await env.TREDO_DB.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action, details_json) VALUES (?, ?, 'tiktok_account', ?, 'tiktok_connected', ?)")
    .bind(crypto.randomUUID(), owner, accountId, JSON.stringify({ scopes: granted, reconnect: Boolean(invite.reconnect_account_id) })).run();
  const name = user?.display_name ? " (" + user.display_name + ")" : "";
  return page("تم ربط الحساب بنجاح ✓", "تم ربط حساب TikTok" + name + " مع TREDO عبر تسجيل الدخول الرسمي. لم يتم نشر أي شيء، ويمكنك فصل الحساب في أي وقت.", true, 200, h);
}

// ---------- admin routes ----------
async function ensureAccessToken(env, cfg, account) {
  const needsRefresh = !account.access_expires_at || new Date(account.access_expires_at).getTime() - Date.now() < 5 * 60 * 1000;
  if (!needsRefresh) return decryptToken(env, account.access_token_enc);
  if (!account.refresh_token_enc) throw Object.assign(new Error("No refresh token."), { code: "no_refresh_token", expired: true });
  let fresh;
  try { fresh = await refreshTokens(cfg, await decryptToken(env, account.refresh_token_enc)); }
  catch (e) { throw Object.assign(new Error(e.message), { code: e.code || "refresh_failed", expired: true }); }
  await env.TREDO_DB.prepare("UPDATE tiktok_accounts SET access_token_enc = ?, refresh_token_enc = COALESCE(?, refresh_token_enc), access_expires_at = ?, refresh_expires_at = COALESCE(?, refresh_expires_at), updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .bind(await encryptToken(env, fresh.access_token), fresh.refresh_token ? await encryptToken(env, fresh.refresh_token) : null, isoIn(fresh.expires_in), fresh.refresh_expires_in ? isoIn(fresh.refresh_expires_in) : null, account.id).run();
  return fresh.access_token;
}

async function syncAccount(env, cfg, owner, accountId) {
  const account = await env.TREDO_DB.prepare("SELECT id, scopes, status, access_token_enc, refresh_token_enc, access_expires_at FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(accountId, owner).first();
  if (!account) return { status: 404, error: "Account not found." };
  if (account.status === "disconnected" || !account.access_token_enc) return { status: 409, error: "Account is disconnected. Reconnect it first." };
  const scopeList = String(account.scopes || "").split(",").filter(Boolean);
  let accessToken;
  try { accessToken = await ensureAccessToken(env, cfg, account); }
  catch (e) {
    await env.TREDO_DB.prepare("UPDATE tiktok_accounts SET status = 'expired', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(String(e.code || "refresh_failed").slice(0, 120), account.id).run();
    return { status: 401, error: "Connection expired. Reconnect this account.", expired: true };
  }
  const result = { profile: false, videos: 0, warnings: [] };
  try {
    const user = await fetchUserInfo(accessToken, scopeList);
    if (user) {
      await env.TREDO_DB.prepare("UPDATE tiktok_accounts SET union_id = COALESCE(NULLIF(?, ''), union_id), username = COALESCE(NULLIF(?, ''), username), display_name = COALESCE(NULLIF(?, ''), display_name), avatar_url = COALESCE(NULLIF(?, ''), avatar_url), follower_count = COALESCE(?, follower_count), following_count = COALESCE(?, following_count), likes_count = COALESCE(?, likes_count), video_count = COALESCE(?, video_count), updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(String(user.union_id || ""), String(user.username || ""), String(user.display_name || ""), String(user.avatar_url || ""), intOrNull(user.follower_count), intOrNull(user.following_count), intOrNull(user.likes_count), intOrNull(user.video_count), account.id).run();
      result.profile = true;
    }
  } catch (e) { result.warnings.push("profile:" + (e.code || "error")); }
  if (scopeList.includes("video.list")) {
    try {
      const videos = await fetchVideos(accessToken);
      for (const v of videos) {
        if (!v?.id) continue;
        await env.TREDO_DB.prepare("INSERT INTO tiktok_videos (account_id, video_id, title, description, cover_image_url, share_url, duration, view_count, like_count, comment_count, share_count, created_time, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) " +
          "ON CONFLICT(account_id, video_id) DO UPDATE SET title=excluded.title, description=excluded.description, cover_image_url=excluded.cover_image_url, share_url=excluded.share_url, duration=excluded.duration, view_count=excluded.view_count, like_count=excluded.like_count, comment_count=excluded.comment_count, share_count=excluded.share_count, created_time=excluded.created_time, fetched_at=CURRENT_TIMESTAMP")
          .bind(account.id, String(v.id), String(v.title || "").slice(0, 300), String(v.video_description || "").slice(0, 2200), String(v.cover_image_url || "").slice(0, 1000), String(v.share_url || "").slice(0, 500), intOrNull(v.duration), intOrNull(v.view_count), intOrNull(v.like_count), intOrNull(v.comment_count), intOrNull(v.share_count), intOrNull(v.create_time)).run();
      }
      result.videos = videos.length;
      await writeSnapshots(env, account.id);
    } catch (e) { result.warnings.push("videos:" + (e.code || "error")); }
  } else {
    result.warnings.push("video.list scope not granted");
    await writeSnapshots(env, account.id);
  }
  const lastError = result.warnings.length && !result.profile && !result.videos ? result.warnings.join(",").slice(0, 200) : "";
  await env.TREDO_DB.prepare("UPDATE tiktok_accounts SET status = 'connected', last_synced_at = CURRENT_TIMESTAMP, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(lastError, account.id).run();
  return { status: 200, result };
}


// ---------- analytics snapshots (one row per account/video per day, latest sync of the day wins) ----------
async function writeSnapshots(env, accountId) {
  const db = env.TREDO_DB;
  const today = new Date().toISOString().slice(0, 10);
  const acc = await db.prepare("SELECT follower_count, following_count, likes_count, video_count FROM tiktok_accounts WHERE id = ?").bind(accountId).first();
  const t = await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(view_count),0) AS views, COALESCE(SUM(like_count),0) AS likes, COALESCE(SUM(comment_count),0) AS comments, COALESCE(SUM(share_count),0) AS shares FROM tiktok_videos WHERE account_id = ?").bind(accountId).first();
  await db.prepare("INSERT INTO tiktok_account_snapshots (account_id, captured_day, captured_at, follower_count, following_count, likes_count, video_count, total_views, total_likes, total_comments, total_shares, videos_tracked) VALUES (?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(account_id, captured_day) DO UPDATE SET captured_at=CURRENT_TIMESTAMP, follower_count=excluded.follower_count, following_count=excluded.following_count, likes_count=excluded.likes_count, video_count=excluded.video_count, total_views=excluded.total_views, total_likes=excluded.total_likes, total_comments=excluded.total_comments, total_shares=excluded.total_shares, videos_tracked=excluded.videos_tracked")
    .bind(accountId, today, acc?.follower_count ?? null, acc?.following_count ?? null, acc?.likes_count ?? null, acc?.video_count ?? null, t?.views ?? 0, t?.likes ?? 0, t?.comments ?? 0, t?.shares ?? 0, t?.n ?? 0).run();
  await db.prepare("INSERT INTO tiktok_video_snapshots (account_id, video_id, captured_day, view_count, like_count, comment_count, share_count) SELECT account_id, video_id, ?, view_count, like_count, comment_count, share_count FROM tiktok_videos WHERE account_id = ? " +
    "ON CONFLICT(account_id, video_id, captured_day) DO UPDATE SET view_count=excluded.view_count, like_count=excluded.like_count, comment_count=excluded.comment_count, share_count=excluded.share_count").bind(today, accountId).run();
}

/** Used by the scheduled (cron) handler: sync every connected account of every owner. Never throws. */
export async function syncAllConnected(env) {
  const cfg = tiktokConfig(env);
  if (!cfg.ready || !env.TREDO_DB) return { skipped: true, synced: 0, failed: 0 };
  // The Worker cron may fire every few minutes: only sync accounts not synced during the last 12 hours (about twice a day).
  const cutoff = new Date(Date.now() - 12 * 3600000).toISOString();
  const rows = await env.TREDO_DB.prepare("SELECT id, owner_email FROM tiktok_accounts WHERE status = 'connected' AND (last_synced_at IS NULL OR datetime(last_synced_at) < datetime(?)) LIMIT 100").bind(cutoff).all();
  let synced = 0, failed = 0;
  for (const a of rows.results || []) {
    try { const out = await syncAccount(env, cfg, a.owner_email, a.id); if (out.error) failed++; else synced++; } catch { failed++; }
  }
  return { skipped: false, synced, failed };
}

// ---------- automatic reports + approval inbox ----------
const isoDay = d => new Date(d).toISOString().slice(0, 10);
export function reportKey(period, now = new Date()) {
  const d = new Date(now);
  if (period === "daily") return isoDay(d);
  if (period === "monthly") return isoDay(d).slice(0, 7);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  return isoDay(new Date(d.getTime() - dow * 86400000)); // week starts Monday (UTC)
}
function reportHeadline(overview) {
  const cmp = overview.comparison, rs = overview.reports;
  const name = id => rs.find(r => r.account.id === id)?.account.name || null;
  return {
    accounts: rs.length, tracked_videos: rs.reduce((s, r) => s + r.totals.tracked_videos, 0), total_views: rs.reduce((s, r) => s + r.totals.views, 0),
    best_account: name(cmp.best_overall), most_active: name(cmp.most_active), declining: cmp.declining.map(d => d.name),
    flags: rs.reduce((s, r) => s + r.flags.length, 0), goals_achieved: overview.goals.filter(g => g.status === "achieved").length, goals_total: overview.goals.length
  };
}
/** Create the report of `period` for this owner if it does not exist yet. Returns the row id or null when it already existed. */
export async function createReport(db, owner, period, now = new Date()) {
  const key = reportKey(period, now);
  const exists = await db.prepare("SELECT id FROM tiktok_reports WHERE owner_email = ? AND period = ? AND period_key = ?").bind(owner, period, key).first();
  if (exists) return null;
  const overview = await buildOverview(db, owner, period, now);
  if (!overview.reports.length) return null;
  const id = crypto.randomUUID();
  const headline = reportHeadline(overview);
  await db.prepare("INSERT OR IGNORE INTO tiktok_reports (id, owner_email, period, period_key, headline_json, summary_json) VALUES (?, ?, ?, ?, ?, ?)").bind(id, owner, period, key, JSON.stringify(headline), JSON.stringify({ headline, overview })).run();
  await db.prepare("DELETE FROM tiktok_reports WHERE owner_email = ? AND period = ? AND id NOT IN (SELECT id FROM tiktok_reports WHERE owner_email = ? AND period = ? ORDER BY generated_at DESC LIMIT 60)").bind(owner, period, owner, period).run();
  return id;
}
/** Cron entry: daily every day; weekly on Monday (or when none exists yet); monthly on the 1st (or when none exists yet). Never throws. */
export async function generateDueReports(env, now = new Date()) {
  if (!env.TREDO_DB) return { created: 0 };
  const db = env.TREDO_DB;
  let created = 0;
  try {
    const owners = (await db.prepare("SELECT DISTINCT owner_email FROM tiktok_accounts WHERE status = 'connected'").all()).results || [];
    for (const { owner_email: owner } of owners) {
      for (const period of ["daily", "weekly", "monthly"]) {
        const due = period === "daily" || (period === "weekly" && now.getUTCDay() === 1) || (period === "monthly" && now.getUTCDate() === 1)
          || !(await db.prepare("SELECT 1 AS x FROM tiktok_reports WHERE owner_email = ? AND period = ?").bind(owner, period).first());
        if (due && await createReport(db, owner, period, now)) created++;
      }
    }
  } catch { /* reports are best-effort; the next tick retries */ }
  return { created };
}
/** What the cron runs: sync accounts (throttled) then generate any report that is due. */
export async function runScheduledTikTok(env) {
  const synced = await syncAllConnected(env).catch(() => ({ synced: 0, failed: 0 }));
  const reports = await generateDueReports(env).catch(() => ({ created: 0 }));
  return { synced, reports };
}

async function loadAnalyticsData(db, email, accountId) {
  const accounts = (await db.prepare("SELECT " + PUBLIC_COLUMNS + " FROM tiktok_accounts WHERE owner_email = ?" + (accountId ? " AND id = ?" : "") + " ORDER BY created_at ASC").bind(...(accountId ? [email, accountId] : [email])).all()).results || [];
  const out = [];
  const since = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
  for (const a of accounts) {
    const videos = (await db.prepare("SELECT video_id, title, description, cover_image_url, share_url, duration, view_count, like_count, comment_count, share_count, created_time FROM tiktok_videos WHERE account_id = ? ORDER BY created_time DESC LIMIT 200").bind(a.id).all()).results || [];
    const snapshots = (await db.prepare("SELECT captured_day, follower_count, following_count, likes_count, video_count, total_views, total_likes, total_comments, total_shares, videos_tracked FROM tiktok_account_snapshots WHERE account_id = ? AND captured_day >= ? ORDER BY captured_day ASC").bind(a.id, since).all()).results || [];
    out.push({ account: a, videos, snapshots });
  }
  return out;
}
async function buildOverview(db, email, period, now = new Date()) {
  const data = await loadAnalyticsData(db, email);
  const reports = data.map(d => buildAccountReport({ account: d.account, videos: d.videos, snapshots: d.snapshots, period, now }));
  const goalsRows = (await db.prepare("SELECT id, account_id, metric, label, period, target, current_value, active FROM tiktok_goals WHERE owner_email = ? AND active = 1 ORDER BY created_at ASC").bind(email).all()).results || [];
  const goals = goalsRows.map(g => {
    const d = data.find(x => x.account.id === g.account_id);
    if (!d) return null;
    const r = reports.find(x => x.account.id === g.account_id);
    return goalProgress(g, r, d.snapshots, d.videos, now);
  }).filter(Boolean);
  return { ok: true, period, generated_at: now.toISOString(), reports, comparison: compareAccounts(reports), goals, notes: [
    "كل الأرقام من TikTok Display API الرسمي عبر الحسابات المرتبطة. لا توجد أرقام افتراضية.",
    "نصوص التعليقات وديموغرافيا الجمهور غير متاحة عبر الـ API، لذلك لا يتم تحليلها."
  ] };
}

export async function handleTikTok(request, env, ctx, cors) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/v1/tiktok/")) return null;

  // Public OAuth routes: GET navigations only, no Access identity, no CORS.
  if (path === "/v1/tiktok/public/start" && request.method === "GET") return handleStart(request, env);
  if (path === "/v1/tiktok/public/callback" && request.method === "GET") return handleCallback(request, env);
  if (path.startsWith("/v1/tiktok/public/")) return safeError("Not found.", 404);

  // Admin routes
  if (!ctx.access) return withCors(safeError("Authentication required.", 401), cors);
  const identity = await ctx.access.getIdentity();
  const email = (identity?.email || "").toLowerCase();
  if (!email || email !== (env.ALLOWED_EMAIL || "").toLowerCase()) return withCors(safeError("This account is not authorized.", 403), cors);
  const reply = (data, status = 200) => withCors(json(data, status), cors);
  const cfg = tiktokConfig(env);

  if (path === "/v1/tiktok/status" && request.method === "GET") {
    return reply({
      ok: true, provider: "TikTok", configured: cfg.ready, oauthReady: cfg.ready, publishingReady: false,
      scopes: cfg.scopes, missing: cfg.missing, database: Boolean(env.TREDO_DB),
      note: "Official Login Kit + Display API only. Publishing (Content Posting API) is not implemented."
    });
  }
  if (!env.TREDO_DB) return reply({ error: { message: "TREDO database is not connected." } }, 503);
  const db = env.TREDO_DB;

  if (path === "/v1/tiktok/accounts" && request.method === "GET") {
    const result = await db.prepare("SELECT " + PUBLIC_COLUMNS + " FROM tiktok_accounts WHERE owner_email = ? ORDER BY created_at DESC").bind(email).all();
    return reply({ ok: true, accounts: result.results || [] });
  }
  if (path === "/v1/tiktok/invites" && request.method === "GET") {
    const result = await db.prepare("SELECT id, label, reconnect_account_id, expires_at, used_at, revoked_at, created_at FROM tiktok_invites WHERE owner_email = ? ORDER BY created_at DESC LIMIT 50").bind(email).all();
    return reply({ ok: true, invites: result.results || [] });
  }
  if (path === "/v1/tiktok/invites" && request.method === "POST") {
    if (!cfg.ready) return reply({ error: { message: "TikTok is not configured on the server yet.", missing: cfg.missing } }, 503);
    let body; try { body = await request.json(); } catch { body = {}; }
    const label = String(body?.label || "").trim().slice(0, 120);
    const days = Math.max(1, Math.min(30, Math.floor(Number(body?.days) || 7)));
    let reconnectId = null;
    if (body?.reconnect_account_id) {
      const target = await db.prepare("SELECT id FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(String(body.reconnect_account_id), email).first();
      if (!target) return reply({ error: { message: "Account not found." } }, 404);
      reconnectId = target.id;
    }
    const token = randomToken(32);
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + days * 86400000).toISOString();
    await db.prepare("INSERT INTO tiktok_invites (id, owner_email, label, token_hash, reconnect_account_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, email, label, await sha256Hex(token), reconnectId, expiresAt).run();
    await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action, details_json) VALUES (?, ?, 'tiktok_invite', ?, 'tiktok_invite_created', ?)")
      .bind(crypto.randomUUID(), email, id, JSON.stringify({ reconnect: Boolean(reconnectId) })).run();
    // The link is shown once; only its hash is stored.
    return reply({ ok: true, invite: { id, label, expires_at: expiresAt, reconnect_account_id: reconnectId, url: url.origin + "/v1/tiktok/public/start?invite=" + token } }, 201);
  }
  const inviteRevoke = path.match(/^\/v1\/tiktok\/invites\/([^/]+)\/revoke$/);
  if (inviteRevoke && request.method === "POST") {
    const r = await db.prepare("UPDATE tiktok_invites SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND owner_email = ? AND used_at IS NULL AND revoked_at IS NULL").bind(inviteRevoke[1], email).run();
    if (!r.meta?.changes) return reply({ error: { message: "Invite not found or already used." } }, 404);
    return reply({ ok: true, id: inviteRevoke[1], revoked: true });
  }

  // ---------- manually imported audience comments (TikTok API gives no comment text) ----------
  if (path === "/v1/tiktok/comments/import" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { body = {}; }
    const account = await db.prepare("SELECT id FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(String(body?.account_id || ""), email).first();
    if (!account) return reply({ error: { message: "Account not found." } }, 404);
    const incoming = (Array.isArray(body?.comments) ? body.comments : String(body?.text || "").split(/\r?\n/)).map(c => normalizeComment(c).slice(0, COMMENT_LIMITS.maxChars)).filter(c => c.length >= 2).slice(0, COMMENT_LIMITS.perImport);
    if (!incoming.length) return reply({ error: { message: "No comments found. Paste one comment per line." } }, 400);
    const videoRef = String(body?.video_ref || "").slice(0, 200);
    let added = 0;
    for (const text of incoming) {
      const r = await db.prepare("INSERT OR IGNORE INTO tiktok_imported_comments (account_id, text_hash, owner_email, video_ref, text) VALUES (?, ?, ?, ?, ?)").bind(account.id, (await sha256Hex(text.toLowerCase())).slice(0, 32), email, videoRef, text).run();
      added += r.meta?.changes ? 1 : 0;
    }
    await db.prepare("DELETE FROM tiktok_imported_comments WHERE account_id = ? AND rowid NOT IN (SELECT rowid FROM tiktok_imported_comments WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)").bind(account.id, account.id, COMMENT_LIMITS.perAccount).run();
    return reply({ ok: true, received: incoming.length, added, duplicates: incoming.length - added }, 201);
  }
  if (path === "/v1/tiktok/comments/analysis" && request.method === "GET") {
    const accountId = url.searchParams.get("account_id") || "";
    const account = await db.prepare("SELECT id FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(accountId, email).first();
    if (!account) return reply({ error: { message: "Account not found." } }, 404);
    const rows = (await db.prepare("SELECT text FROM tiktok_imported_comments WHERE account_id = ? ORDER BY created_at DESC LIMIT ?").bind(account.id, COMMENT_LIMITS.perAccount).all()).results || [];
    return reply({ ok: true, source: "manual_import", analysis: analyzeComments(rows.map(r => r.text)) });
  }
  if (path === "/v1/tiktok/comments/clear" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { body = {}; }
    const account = await db.prepare("SELECT id FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(String(body?.account_id || ""), email).first();
    if (!account) return reply({ error: { message: "Account not found." } }, 404);
    const r = await db.prepare("DELETE FROM tiktok_imported_comments WHERE account_id = ?").bind(account.id).run();
    return reply({ ok: true, deleted: r.meta?.changes ?? 0 });
  }

  // ---------- automatic reports + approvals ----------
  if (path === "/v1/tiktok/reports" && request.method === "GET") {
    const status = ["pending", "approved", "rejected"].includes(url.searchParams.get("status")) ? url.searchParams.get("status") : null;
    const rows = (await db.prepare("SELECT id, period, period_key, generated_at, status, decided_at, decision_note, headline_json FROM tiktok_reports WHERE owner_email = ?" + (status ? " AND status = ?" : "") + " ORDER BY generated_at DESC LIMIT 60").bind(...(status ? [email, status] : [email])).all()).results || [];
    const pending = (await db.prepare("SELECT COUNT(*) AS n FROM tiktok_reports WHERE owner_email = ? AND status = 'pending'").bind(email).first())?.n || 0;
    return reply({ ok: true, pending, reports: rows.map(r => { let h = null; try { h = JSON.parse(r.headline_json); } catch {} const { headline_json, ...rest } = r; return { ...rest, headline: h }; }) });
  }
  if (path === "/v1/tiktok/reports/generate" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { body = {}; }
    const p = PERIODS.includes(body?.period) ? body.period : "weekly";
    const id = await createReport(db, email, p);
    return reply({ ok: true, created: Boolean(id), id, note: id ? null : "تقرير هذه الفترة موجود أصلاً أو لا توجد حسابات." }, id ? 201 : 200);
  }
  const reportOne = path.match(/^\/v1\/tiktok\/reports\/([^/]+)(?:\/(decision))?$/);
  if (reportOne && !["generate"].includes(reportOne[1])) {
    const row = await db.prepare("SELECT id, period, period_key, generated_at, status, decided_at, decision_note, summary_json FROM tiktok_reports WHERE id = ? AND owner_email = ?").bind(reportOne[1], email).first();
    if (!row) return reply({ error: { message: "Report not found." } }, 404);
    if (!reportOne[2] && request.method === "GET") { const { summary_json, ...meta } = row; let data = {}; try { data = JSON.parse(summary_json); } catch {} return reply({ ok: true, report: { ...meta, ...data } }); }
    if (reportOne[2] === "decision" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { body = {}; }
      const decision = body?.decision === "approve" ? "approved" : body?.decision === "reject" ? "rejected" : null;
      if (!decision) return reply({ error: { message: "decision must be approve or reject." } }, 400);
      await db.prepare("UPDATE tiktok_reports SET status = ?, decided_at = CURRENT_TIMESTAMP, decision_note = ? WHERE id = ? AND owner_email = ?").bind(decision, String(body?.note || "").slice(0, 500), row.id, email).run();
      await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action, details_json) VALUES (?, ?, 'tiktok_report', ?, ?, ?)").bind(crypto.randomUUID(), email, row.id, "tiktok_report_" + decision, JSON.stringify({ period: row.period, period_key: row.period_key })).run();
      return reply({ ok: true, id: row.id, status: decision });
    }
  }

  // ---------- analytics ----------
  const period = PERIODS.includes(url.searchParams.get("period")) ? url.searchParams.get("period") : "weekly";
  if (path === "/v1/tiktok/analytics" && request.method === "GET") return reply(await buildOverview(db, email, period));
  if (path === "/v1/tiktok/ai-context" && request.method === "GET") {
    const overview = await buildOverview(db, email, period);
    let commentText = "";
    for (const r of overview.reports) {
      const rows = (await db.prepare("SELECT text FROM tiktok_imported_comments WHERE account_id = ? ORDER BY created_at DESC LIMIT 400").bind(r.account.id).all()).results || [];
      if (!rows.length) continue;
      const a = analyzeComments(rows.map(x => x.text));
      commentText += "\nتعليقات مستوردة يدوياً لحساب " + r.account.name + " (" + a.total + " تعليق، ليست من TikTok API): مشاعر موجب " + a.sentiment.positive_pct + "% / سلبي " + a.sentiment.negative_pct + "% | أسئلة متكررة: " + a.questions.slice(0, 5).map(q => "«" + q.text.slice(0, 70) + "»×" + q.count).join(" ؛ ") + " | مواضيع: " + a.topics.slice(0, 8).map(t => t.word + "(" + t.count + ")").join("، ") + " | أمثلة: " + rows.slice(0, 12).map(x => "«" + x.text.slice(0, 90) + "»").join(" ");
    }
    let planText = "";
    const plan = await db.prepare("SELECT period_key, summary_json FROM tiktok_reports WHERE owner_email = ? AND period = 'weekly' AND status = 'approved' ORDER BY decided_at DESC LIMIT 1").bind(email).first();
    if (plan) { try { const o = JSON.parse(plan.summary_json).overview; planText = "\nالخطة الأسبوعية التي وافق عليها المدير (أسبوع " + plan.period_key + "): " + o.reports.map(r => r.account.name + ": " + r.insights.next_week.slice(0, 4).join(" • ")).join(" || "); } catch {} }
    return reply({ ok: true, period, accounts: overview.reports.length, text: overview.reports.length ? (aiContext(overview, overview.goals) + planText + commentText).slice(0, 9000) : "لا توجد حسابات TikTok مرتبطة بعد، لذلك لا توجد بيانات TikTok لتحليلها." });
  }
  const reportMatch = path.match(/^\/v1\/tiktok\/accounts\/([^/]+)\/report$/);
  if (reportMatch && request.method === "GET") {
    const [d] = await loadAnalyticsData(db, email, reportMatch[1]);
    if (!d) return reply({ error: { message: "Account not found." } }, 404);
    return reply({ ok: true, report: buildAccountReport({ account: d.account, videos: d.videos, snapshots: d.snapshots, period }) });
  }
  if (path === "/v1/tiktok/sync-all" && request.method === "POST") {
    if (!cfg.ready) return reply({ error: { message: "TikTok is not configured on the server yet.", missing: cfg.missing } }, 503);
    const rows = (await db.prepare("SELECT id FROM tiktok_accounts WHERE owner_email = ? AND status = 'connected'").bind(email).all()).results || [];
    const results = [];
    for (const a of rows) {
      const out = await syncAccount(env, cfg, email, a.id);
      results.push({ id: a.id, ok: !out.error, error: out.error || null, videos: out.result?.videos ?? 0, warnings: out.result?.warnings || [] });
    }
    return reply({ ok: true, results });
  }
  if (path === "/v1/tiktok/goals" && request.method === "GET") {
    const result = await db.prepare("SELECT id, account_id, metric, label, period, target, current_value, active, created_at FROM tiktok_goals WHERE owner_email = ? AND active = 1 ORDER BY created_at ASC").bind(email).all();
    return reply({ ok: true, goals: result.results || [], metrics: GOAL_METRICS });
  }
  if (path === "/v1/tiktok/goals" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { body = {}; }
    const metric = String(body?.metric || "");
    const target = Number(body?.target);
    if (!GOAL_METRICS[metric]) return reply({ error: { message: "Unknown goal metric." } }, 400);
    if (!Number.isFinite(target) || target <= 0 || target > 1e12) return reply({ error: { message: "Target must be a positive number." } }, 400);
    const account = await db.prepare("SELECT id FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(String(body?.account_id || ""), email).first();
    if (!account) return reply({ error: { message: "Account not found." } }, 404);
    const goalPeriod = body?.period === "monthly" ? "monthly" : "weekly";
    const id = crypto.randomUUID();
    await db.prepare("INSERT INTO tiktok_goals (id, owner_email, account_id, metric, label, period, target, current_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, email, account.id, metric, String(body?.label || "").slice(0, 120), goalPeriod, target, metric === "manual" && Number.isFinite(Number(body?.current_value)) ? Number(body.current_value) : null).run();
    return reply({ ok: true, id }, 201);
  }
  const goalAction = path.match(/^\/v1\/tiktok\/goals\/([^/]+)\/(update|delete)$/);
  if (goalAction && request.method === "POST") {
    const goal = await db.prepare("SELECT id, metric FROM tiktok_goals WHERE id = ? AND owner_email = ?").bind(goalAction[1], email).first();
    if (!goal) return reply({ error: { message: "Goal not found." } }, 404);
    if (goalAction[2] === "delete") { await db.prepare("UPDATE tiktok_goals SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(goal.id).run(); return reply({ ok: true, id: goal.id, deleted: true }); }
    let body; try { body = await request.json(); } catch { body = {}; }
    const target = body?.target === undefined ? null : Number(body.target);
    if (target !== null && (!Number.isFinite(target) || target <= 0)) return reply({ error: { message: "Target must be a positive number." } }, 400);
    const cv = body?.current_value === undefined ? null : Number(body.current_value);
    await db.prepare("UPDATE tiktok_goals SET target = COALESCE(?, target), current_value = CASE WHEN ? = 1 AND metric = 'manual' THEN ? ELSE current_value END, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(target, cv !== null && Number.isFinite(cv) ? 1 : 0, cv, goal.id).run();
    return reply({ ok: true, id: goal.id });
  }

  const videosMatch = path.match(/^\/v1\/tiktok\/accounts\/([^/]+)\/videos$/);
  if (videosMatch && request.method === "GET") {
    const account = await db.prepare("SELECT id FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(videosMatch[1], email).first();
    if (!account) return reply({ error: { message: "Account not found." } }, 404);
    const result = await db.prepare("SELECT video_id, title, description, cover_image_url, share_url, duration, view_count, like_count, comment_count, share_count, created_time, fetched_at FROM tiktok_videos WHERE account_id = ? ORDER BY created_time DESC LIMIT 50").bind(account.id).all();
    return reply({ ok: true, videos: result.results || [] });
  }
  const action = path.match(/^\/v1\/tiktok\/accounts\/([^/]+)\/(sync|disconnect|remove)$/);
  if (action && request.method === "POST") {
    const [, accountId, op] = action;
    if (op === "sync") {
      if (!cfg.ready) return reply({ error: { message: "TikTok is not configured on the server yet.", missing: cfg.missing } }, 503);
      const out = await syncAccount(env, cfg, email, accountId);
      if (out.error) return reply({ error: { message: out.error }, expired: Boolean(out.expired) }, out.status);
      return reply({ ok: true, id: accountId, ...out.result });
    }
    const account = await db.prepare("SELECT id, status, access_token_enc FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(accountId, email).first();
    if (!account) return reply({ error: { message: "Account not found." } }, 404);
    if (op === "disconnect") {
      let revoked = false;
      if (cfg.ready && account.access_token_enc) {
        try { revoked = await revokeToken(cfg, await decryptToken(env, account.access_token_enc)); } catch { revoked = false; }
      }
      await db.prepare("UPDATE tiktok_accounts SET status = 'disconnected', access_token_enc = NULL, refresh_token_enc = NULL, access_expires_at = NULL, refresh_expires_at = NULL, disconnected_at = CURRENT_TIMESTAMP, last_error = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(account.id).run();
      await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action, details_json) VALUES (?, ?, 'tiktok_account', ?, 'tiktok_disconnected', ?)")
        .bind(crypto.randomUUID(), email, account.id, JSON.stringify({ revoked_at_tiktok: revoked })).run();
      return reply({ ok: true, id: account.id, status: "disconnected", revoked_at_tiktok: revoked });
    }
    // remove: only after disconnect, deletes the stored record and cached videos
    if (account.status !== "disconnected") return reply({ error: { message: "Disconnect the account before removing it." } }, 409);
    await db.prepare("DELETE FROM tiktok_videos WHERE account_id = ?").bind(account.id).run();
    await db.prepare("DELETE FROM tiktok_accounts WHERE id = ? AND owner_email = ?").bind(account.id, email).run();
    await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action) VALUES (?, ?, 'tiktok_account', ?, 'tiktok_removed')").bind(crypto.randomUUID(), email, account.id).run();
    return reply({ ok: true, id: account.id, removed: true });
  }
  return reply({ error: { message: "Not found." } }, 404);
}
