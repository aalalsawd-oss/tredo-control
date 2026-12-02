const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function corsHeaders(origin, env) {
  // Comma-separated exact origins; never use a wildcard with credentials.
  const allowedOrigins = new Set([
    ...(env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || "").split(",").map(value => value.trim()).filter(Boolean),
    "https://e00e1a60.tredo-control-preview.pages.dev",
    "https://e6ffd947.tredo-control-preview.pages.dev",
    "https://feature-content-studio.tredo-control-preview.pages.dev",
    "https://tredo-control-preview.pages.dev"
  ]);
  if (!origin || !allowedOrigins.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Credentials": "true",
    "Vary": "Origin"
  };
}

function withCors(response, headers) {
  const h = new Headers(response.headers);
  for (const [k, v] of Object.entries(headers)) h.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}

async function enforceRateLimit(env, email) {
  if (!env.RATE_LIMITER) return true;
  const id = env.RATE_LIMITER.idFromName(email.toLowerCase());
  const stub = env.RATE_LIMITER.get(id);
  const res = await stub.fetch("https://rate-limit/check", { method: "POST" });
  return res.status === 200;
}

function safeError(message, status = 400) {
  return json({ error: { message } }, status);
}

export default {
  async scheduled(controller, env, ctx) {
    if (!env.TREDO_DB) return;
    const now = new Date().toISOString();
    const due = await env.TREDO_DB.prepare(
      "SELECT id, owner_email FROM posts WHERE status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ? LIMIT 100"
    ).bind(now).all();
    for (const post of (due.results || [])) {
      await env.TREDO_DB.prepare(
        "UPDATE posts SET status = 'ready_to_publish', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND owner_email = ? AND status = 'scheduled'"
      ).bind(post.id, post.owner_email).run();
      await env.TREDO_DB.prepare(
        "INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action, details_json) VALUES (?, ?, 'post', ?, 'scheduled_time_reached', ?)"
      ).bind(crypto.randomUUID(), post.owner_email, post.id, JSON.stringify({ reached_at: now, note: "Awaiting TikTok publishing integration" })).run();
    }
  },
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin");
    const cors = corsHeaders(origin, env);

    if (request.method === "OPTIONS") {
      if (!Object.keys(cors).length) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }

    if (origin && !Object.keys(cors).length) return safeError("Origin not allowed.", 403);

    const studioUrl = new URL(request.url);
    if (studioUrl.pathname.startsWith("/v1/studio/")) {
      if (!ctx.access) return withCors(safeError("Authentication required.", 401), cors);
      const identity = await ctx.access.getIdentity();
      const email = identity?.email || "";
      if (!email || email.toLowerCase() !== (env.ALLOWED_EMAIL || "").toLowerCase()) {
        return withCors(safeError("This account is not authorized.", 403), cors);
      }
      if (!env.TREDO_DB) return withCors(safeError("TREDO database is not connected.", 503), cors);
      const db = env.TREDO_DB;
      const owner = email.toLowerCase();

      // Leads: server-side source of truth for the CRM list.
      if (studioUrl.pathname === "/v1/studio/leads" && request.method === "GET") {
        const result = await db.prepare("SELECT l.id, l.name, l.channel, l.product, l.question, l.status, l.created_at, l.updated_at, (SELECT value_text FROM workspace_settings WHERE owner_email = l.owner_email AND setting_key = 'lead_profile:' || l.id LIMIT 1) AS profile_json FROM leads l WHERE l.owner_email = ? ORDER BY l.created_at DESC LIMIT 1000").bind(owner).all();
        return withCors(json({ ok: true, leads: result.results || [] }, 200, { "Cache-Control": "no-store" }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/leads" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const id = String(body.id || crypto.randomUUID()).slice(0, 80);
        const name = String(body.name || "").slice(0, 120);
        const channel = String(body.channel || "").slice(0, 80);
        const product = String(body.product || "غير محدد").slice(0, 80);
        const question = String(body.question || "").slice(0, 3000);
        const status = String(body.status || "جديد").slice(0, 40);
        if (!name && !question) return withCors(safeError("Name or question is required.", 400), cors);
        await db.prepare("INSERT INTO leads (id, owner_email, name, channel, product, question, status) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, channel=excluded.channel, product=excluded.product, question=excluded.question, status=excluded.status, updated_at=CURRENT_TIMESTAMP WHERE leads.owner_email=excluded.owner_email").bind(id, owner, name, channel, product, question, status).run();
        return withCors(json({ ok: true, id }, 201), cors);
      }
      const leadProfile = studioUrl.pathname.match(/^\/v1\/studio\/leads\/([^/]+)\/profile$/);
      if (leadProfile && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const lead = await db.prepare("SELECT id FROM leads WHERE id = ? AND owner_email = ?").bind(leadProfile[1], owner).first();
        if (!lead) return withCors(safeError("Lead not found.", 404), cors);
        const profile = {
          interest: String(body.interest || "متوسط").slice(0, 30),
          score: Math.max(1, Math.min(5, Math.floor(Number(body.score) || 3))),
          next_followup: String(body.next_followup || "").slice(0, 10),
          notes: String(body.notes || "").slice(0, 3000),
          updated_at: new Date().toISOString()
        };
        await db.prepare("INSERT INTO workspace_settings (owner_email, setting_key, value_text, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(owner_email, setting_key) DO UPDATE SET value_text=excluded.value_text, updated_at=CURRENT_TIMESTAMP")
          .bind(owner, "lead_profile:" + leadProfile[1], JSON.stringify(profile)).run();
        return withCors(json({ ok: true, profile }), cors);
      }
      const leadFollowups = studioUrl.pathname.match(/^\/v1\/studio\/leads\/([^/]+)\/followups$/);
      if (leadFollowups && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const lead = await db.prepare("SELECT id FROM leads WHERE id = ? AND owner_email = ?").bind(leadFollowups[1], owner).first();
        if (!lead) return withCors(safeError("Lead not found.", 404), cors);
        const key = "lead_profile:" + leadFollowups[1];
        const stored = await db.prepare("SELECT value_text FROM workspace_settings WHERE owner_email = ? AND setting_key = ?").bind(owner, key).first();
        let profile = {}; try { profile = JSON.parse(stored?.value_text || "{}"); } catch {}
        const entry = {
          id: crypto.randomUUID(),
          type: String(body.type || "مكالمة").slice(0, 30),
          note: String(body.note || "").trim().slice(0, 1500),
          occurred_at: String(body.occurred_at || new Date().toISOString()).slice(0, 30),
          created_at: new Date().toISOString()
        };
        if (!entry.note) return withCors(safeError("Follow-up note is required.", 400), cors);
        profile.followups = Array.isArray(profile.followups) ? profile.followups : [];
        profile.followups.unshift(entry);
        profile.followups = profile.followups.slice(0, 100);
        profile.updated_at = new Date().toISOString();
        await db.prepare("INSERT INTO workspace_settings (owner_email, setting_key, value_text, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(owner_email, setting_key) DO UPDATE SET value_text=excluded.value_text, updated_at=CURRENT_TIMESTAMP")
          .bind(owner, key, JSON.stringify(profile)).run();
        return withCors(json({ ok: true, followup: entry, followups: profile.followups }), cors);
      }
      const leadStatus = studioUrl.pathname.match(/^\/v1\/studio\/leads\/([^/]+)\/status$/);
      if (leadStatus && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const status = String(body.status || "").slice(0, 40);
        if (!status) return withCors(safeError("Status is required.", 400), cors);
        const result = await db.prepare("UPDATE leads SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND owner_email = ?").bind(status, leadStatus[1], owner).run();
        if (!result.meta?.changes) return withCors(safeError("Lead not found.", 404), cors);
        return withCors(json({ ok: true, id: leadStatus[1], status }), cors);
      }

      // Weekly performance metrics: one row per owner and week.
      if (studioUrl.pathname === "/v1/studio/metrics" && request.method === "GET") {
        const result = await db.prepare("SELECT week, views, visits, likes, comments, shares, followers, telegram_joins, created_at, updated_at FROM metrics WHERE owner_email = ? ORDER BY week DESC LIMIT 104").bind(owner).all();
        return withCors(json({ ok: true, metrics: result.results || [] }, 200, { "Cache-Control": "no-store" }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/metrics" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const week = String(body.week || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) return withCors(safeError("A valid week date is required.", 400), cors);
        const n = key => Math.max(0, Math.min(2147483647, Math.floor(Number(body[key]) || 0)));
        const id = crypto.randomUUID();
        await db.prepare("INSERT INTO metrics (id, owner_email, week, views, visits, likes, comments, shares, followers, telegram_joins) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(owner_email, week) DO UPDATE SET views=excluded.views, visits=excluded.visits, likes=excluded.likes, comments=excluded.comments, shares=excluded.shares, followers=excluded.followers, telegram_joins=excluded.telegram_joins, updated_at=CURRENT_TIMESTAMP").bind(id, owner, week, n("views"), n("visits"), n("likes"), n("comments"), n("shares"), n("followers"), n("telegram_joins")).run();
        return withCors(json({ ok: true, week }), cors);
      }

      // Workspace settings are explicitly allow-listed; secrets never belong here.
      if (studioUrl.pathname === "/v1/studio/settings" && request.method === "GET") {
        const result = await db.prepare("SELECT setting_key, value_text, updated_at FROM workspace_settings WHERE owner_email = ?").bind(owner).all();
        return withCors(json({ ok: true, settings: Object.fromEntries((result.results || []).map(row => [row.setting_key, row.value_text])) }, 200, { "Cache-Control": "no-store" }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/settings" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const allowed = ["brand", "lessons", "ai_model", "approval_queue", "social_config", "assistant_chat"];
        const entries = Object.entries(body || {}).filter(([key, value]) => allowed.includes(key) && typeof value === "string");
        if (!entries.length) return withCors(safeError("No supported settings supplied.", 400), cors);
        for (const [key, value] of entries) {
          await db.prepare("INSERT INTO workspace_settings (owner_email, setting_key, value_text, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(owner_email, setting_key) DO UPDATE SET value_text=excluded.value_text, updated_at=CURRENT_TIMESTAMP").bind(owner, key, value.slice(0, key === "approval_queue" ? 240000 : key === "social_config" ? 12000 : key === "assistant_chat" ? 30000 : 60000)).run();
        }
        return withCors(json({ ok: true, saved: entries.map(([key]) => key) }), cors);
      }

      // Agent run history stores outputs only when the user explicitly saves/submits them.
      if (studioUrl.pathname === "/v1/studio/runs" && request.method === "GET") {
        const result = await db.prepare("SELECT id, agent_id, task, output, status, created_at FROM agent_runs WHERE owner_email = ? ORDER BY created_at DESC LIMIT 100").bind(owner).all();
        return withCors(json({ ok: true, runs: result.results || [] }, 200, { "Cache-Control": "no-store" }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/runs" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const id = String(body.id || crypto.randomUUID()).slice(0, 80);
        const agentId = String(body.agent_id || "").slice(0, 80);
        const task = String(body.task || "").slice(0, 5000);
        const output = String(body.output || "").slice(0, 20000);
        const status = String(body.status || "completed").slice(0, 40);
        if (!agentId || !output) return withCors(safeError("Agent and output are required.", 400), cors);
        await db.prepare("INSERT INTO agent_runs (id, owner_email, agent_id, task, output, status) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING").bind(id, owner, agentId, task, output, status).run();
        return withCors(json({ ok: true, id }, 201), cors);
      }

      // Upload metadata only. Media bytes remain in the user's chosen local folder for now.
      if (studioUrl.pathname === "/v1/studio/uploads" && request.method === "GET") {
        const result = await db.prepare("SELECT id, file_name, content_type, note, status, created_at FROM upload_records WHERE owner_email = ? ORDER BY created_at DESC LIMIT 500").bind(owner).all();
        return withCors(json({ ok: true, uploads: result.results || [] }, 200, { "Cache-Control": "no-store" }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/uploads" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const id = String(body.id || crypto.randomUUID()).slice(0, 80);
        const fileName = String(body.file_name || "").slice(0, 255);
        if (!fileName) return withCors(safeError("File name is required.", 400), cors);
        await db.prepare("INSERT INTO upload_records (id, owner_email, file_name, content_type, note, status) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET file_name=excluded.file_name, content_type=excluded.content_type, note=excluded.note, status=excluded.status WHERE upload_records.owner_email=excluded.owner_email").bind(id, owner, fileName, String(body.content_type || "").slice(0, 100), String(body.note || "").slice(0, 2000), String(body.status || "جديد").slice(0, 40)).run();
        return withCors(json({ ok: true, id }, 201), cors);
      }

      const uploadStatus = studioUrl.pathname.match(/^\/v1\/studio\/uploads\/([^/]+)\/status$/);
      if (uploadStatus && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const status = String(body.status || "").slice(0, 40);
        if (!status) return withCors(safeError("Status is required.", 400), cors);
        const result = await db.prepare("UPDATE upload_records SET status = ? WHERE id = ? AND owner_email = ?").bind(status, uploadStatus[1], owner).run();
        if (!result.meta?.changes) return withCors(safeError("Upload not found.", 404), cors);
        return withCors(json({ ok: true, id: uploadStatus[1], status }), cors);
      }

      const accountDelete = studioUrl.pathname.match(/^\/v1\/studio\/accounts\/([^/]+)\/delete$/);
      if (accountDelete && request.method === "POST") {
        const accountId = accountDelete[1];
        const account = await db.prepare("SELECT id FROM accounts WHERE id = ? AND owner_email = ?").bind(accountId, email.toLowerCase()).first();
        if (!account) return withCors(safeError("Account not found.", 404), cors);
        const used = await db.prepare("SELECT COUNT(*) AS n FROM posts WHERE account_id = ? AND owner_email = ?").bind(accountId, email.toLowerCase()).first();
        if (used && Number(used.n) > 0) return withCors(safeError("Account still has posts. Delete or move them first.", 409), cors);
        await db.prepare("DELETE FROM accounts WHERE id = ? AND owner_email = ?").bind(accountId, email.toLowerCase()).run();
        await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action) VALUES (?, ?, 'account', ?, 'account_deleted')").bind(crypto.randomUUID(), email.toLowerCase(), accountId).run();
        return withCors(json({ ok: true, id: accountId, deleted: true }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/accounts" && request.method === "GET") {
        const result = await db.prepare("SELECT id, platform, username, display_name, status, created_at FROM accounts WHERE owner_email = ? ORDER BY created_at DESC").bind(email.toLowerCase()).all();
        return withCors(json({ ok: true, accounts: result.results || [] }, 200, { "Cache-Control": "no-store" }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/accounts" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const username = String(body.username || "").trim().replace(/^@/, "");
        const displayName = String(body.display_name || "").trim().slice(0, 100);
        if (!username || username.length > 80) return withCors(safeError("A valid username is required.", 400), cors);
        const id = crypto.randomUUID();
        await db.prepare("INSERT INTO accounts (id, owner_email, platform, username, display_name, status) VALUES (?, ?, 'tiktok', ?, ?, 'draft')").bind(id, email.toLowerCase(), username, displayName).run();
        await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action, details_json) VALUES (?, ?, 'account', ?, 'account_added', ?)").bind(crypto.randomUUID(), email.toLowerCase(), id, JSON.stringify({ username })).run();
        return withCors(json({ ok: true, id, username, display_name: displayName, status: "draft" }, 201), cors);
      }
      if (studioUrl.pathname === "/v1/studio/ready" && request.method === "GET") {
        const result = await db.prepare("SELECT id, account_id, title, caption, hashtags, scheduled_at, status FROM posts WHERE owner_email = ? AND status = 'ready_to_publish' ORDER BY scheduled_at ASC LIMIT 100").bind(email.toLowerCase()).all();
        return withCors(json({ ok: true, posts: result.results || [], publishing_enabled: false, note: "Ready queue only. TikTok publishing is not enabled until official OAuth and API approval are configured." }, 200, { "Cache-Control": "no-store" }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/posts" && request.method === "GET") {
        const result = await db.prepare("SELECT id, account_id, title, caption, hashtags, notes, media_name, media_type, scheduled_at, status, ai_reason, approved_at, rejected_at, published_at, created_at FROM posts WHERE owner_email = ? ORDER BY COALESCE(scheduled_at, created_at) DESC LIMIT 500").bind(email.toLowerCase()).all();
        return withCors(json({ ok: true, posts: result.results || [] }, 200, { "Cache-Control": "no-store" }), cors);
      }
      if (studioUrl.pathname === "/v1/studio/posts" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const id = String(body.id || crypto.randomUUID()).slice(0, 80);
        const title = String(body.title || "").slice(0, 200);
        const caption = String(body.caption || "").slice(0, 4000);
        const hashtags = String(body.hashtags || "").slice(0, 1000);
        const notes = String(body.notes || "").slice(0, 2000);
        const accountId = String(body.account_id || "").slice(0, 80) || null;
        const scheduledAt = body.scheduled_at ? new Date(body.scheduled_at).toISOString() : null;
        const mediaName = String(body.media_name || "").slice(0, 255) || null;
        const mediaType = String(body.media_type || "").slice(0, 100) || null;
        if (accountId) {
          const account = await db.prepare("SELECT id FROM accounts WHERE id = ? AND owner_email = ?").bind(accountId, email.toLowerCase()).first();
          if (!account) return withCors(safeError("Account not found.", 404), cors);
        }
        await db.prepare("INSERT INTO posts (id, owner_email, account_id, title, caption, hashtags, notes, media_name, media_type, scheduled_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval')").bind(id, email.toLowerCase(), accountId, title, caption, hashtags, notes, mediaName, mediaType, scheduledAt).run();
        await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action, details_json) VALUES (?, ?, 'post', ?, 'post_created', ?)").bind(crypto.randomUUID(), email.toLowerCase(), id, JSON.stringify({ status: "pending_approval" })).run();
        return withCors(json({ ok: true, id, status: "pending_approval" }, 201), cors);
      }
      // "/delete" and "/edit" POST aliases exist because Cloudflare Access blocks CORS preflights,
      // and DELETE/PATCH always need one from a browser on another origin.
      const deleteMatch = studioUrl.pathname.match(/^\/v1\/studio\/posts\/([^/]+?)(\/delete)?$/);
      if (deleteMatch && ((request.method === "DELETE" && !deleteMatch[2]) || (request.method === "POST" && deleteMatch[2]))) {
        const postId = deleteMatch[1];
        const post = await db.prepare("SELECT id FROM posts WHERE id = ? AND owner_email = ?").bind(postId, email.toLowerCase()).first();
        if (!post) return withCors(safeError("Post not found.", 404), cors);
        await db.prepare("DELETE FROM posts WHERE id = ? AND owner_email = ?").bind(postId, email.toLowerCase()).run();
        await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action) VALUES (?, ?, 'post', ?, 'post_deleted')").bind(crypto.randomUUID(), email.toLowerCase(), postId).run();
        return withCors(json({ ok: true, id: postId, deleted: true }), cors);
      }
      const editMatch = studioUrl.pathname.match(/^\/v1\/studio\/posts\/([^/]+?)(\/edit)?$/);
      if (editMatch && ((request.method === "PATCH" && !editMatch[2]) || (request.method === "POST" && editMatch[2]))) {
        let body; try { body = await request.json(); } catch { return withCors(safeError("Invalid JSON.", 400), cors); }
        const postId = editMatch[1];
        const existing = await db.prepare("SELECT id, status FROM posts WHERE id = ? AND owner_email = ?").bind(postId, email.toLowerCase()).first();
        if (!existing) return withCors(safeError("Post not found.", 404), cors);
        if (existing.status !== "pending_approval") return withCors(safeError("Only pending posts can be edited.", 409), cors);
        const title = String(body.title || "").slice(0, 200);
        const caption = String(body.caption || "").slice(0, 4000);
        const hashtags = String(body.hashtags || "").slice(0, 1000);
        const notes = String(body.notes || "").slice(0, 2000);
        const accountId = String(body.account_id || "").slice(0, 80) || null;
        const mediaName = body.media_name === undefined ? null : (String(body.media_name || "").slice(0, 255) || null);
        const mediaType = body.media_type === undefined ? null : (String(body.media_type || "").slice(0, 100) || null);
        const scheduledAt = body.scheduled_at ? new Date(body.scheduled_at).toISOString() : null;
        if (accountId) {
          const account = await db.prepare("SELECT id FROM accounts WHERE id = ? AND owner_email = ?").bind(accountId, email.toLowerCase()).first();
          if (!account) return withCors(safeError("Account not found.", 404), cors);
        }
        await db.prepare("UPDATE posts SET account_id=COALESCE(?, account_id), title=?, caption=?, hashtags=?, notes=?, media_name=COALESCE(?, media_name), media_type=COALESCE(?, media_type), scheduled_at=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND owner_email=?").bind(accountId, title, caption, hashtags, notes, mediaName, mediaType, scheduledAt, postId, email.toLowerCase()).run();
        await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action) VALUES (?, ?, 'post', ?, 'post_edited')").bind(crypto.randomUUID(), email.toLowerCase(), postId).run();
        return withCors(json({ ok: true, id: postId, status: "pending_approval" }), cors);
      }
      const action = studioUrl.pathname.match(/^\/v1\/studio\/posts\/([^/]+)\/(approve|reject|published)$/);
      if (action && request.method === "POST") {
        const postId = action[1], operation = action[2];
        const post = await db.prepare("SELECT id, status FROM posts WHERE id = ? AND owner_email = ?").bind(postId, email.toLowerCase()).first();
        if (!post) return withCors(safeError("Post not found.", 404), cors);
        if (operation === "approve" && post.status !== "pending_approval") return withCors(safeError("Only pending posts can be approved.", 409), cors);
        if (operation === "reject" && post.status !== "pending_approval") return withCors(safeError("Only pending posts can be rejected.", 409), cors);
        if (operation === "published" && !["scheduled", "ready_to_publish"].includes(post.status)) return withCors(safeError("Only approved posts can be marked as published.", 409), cors);
        const status = operation === "approve" ? "scheduled" : operation === "reject" ? "rejected" : "published";
        const column = operation === "approve" ? "approved_at" : operation === "reject" ? "rejected_at" : "published_at";
        await db.prepare("UPDATE posts SET status = ?, " + column + " = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND owner_email = ?").bind(status, postId, email.toLowerCase()).run();
        await db.prepare("INSERT INTO activity_log (id, owner_email, entity_type, entity_id, action) VALUES (?, ?, 'post', ?, ?)").bind(crypto.randomUUID(), email.toLowerCase(), postId, "post_" + operation).run();
        return withCors(json({ ok: true, id: postId, status }), cors);
      }
      return withCors(safeError("Not found.", 404), cors);
    }

    if (request.method === "GET" && new URL(request.url).pathname === "/v1/tiktok/status") {
      if (!ctx.access) return withCors(safeError("Authentication required.", 401), cors);
      const identity = await ctx.access.getIdentity();
      if (!identity?.email || identity.email.toLowerCase() !== (env.ALLOWED_EMAIL || "").toLowerCase()) {
        return withCors(safeError("This account is not authorized.", 403), cors);
      }
      return withCors(json({
        ok: true,
        provider: "TikTok",
        configured: Boolean(env.TIKTOK_CLIENT_KEY && env.TIKTOK_CLIENT_SECRET && env.TIKTOK_REDIRECT_URI),
        oauthReady: Boolean(env.TIKTOK_CLIENT_KEY && env.TIKTOK_CLIENT_SECRET && env.TIKTOK_REDIRECT_URI),
        publishingReady: false,
        missing: [
          ...(!env.TIKTOK_CLIENT_KEY ? ["TIKTOK_CLIENT_KEY"] : []),
          ...(!env.TIKTOK_CLIENT_SECRET ? ["TIKTOK_CLIENT_SECRET"] : []),
          ...(!env.TIKTOK_REDIRECT_URI ? ["TIKTOK_REDIRECT_URI"] : [])
        ],
        note: "TikTok OAuth and Content Posting API permissions still need to be configured and reviewed."
      }), cors);
    }

    if (request.method === "GET" && new URL(request.url).pathname === "/health") {
      if (!ctx.access) return withCors(safeError("Authentication required.", 401), cors);
      const identity = await ctx.access.getIdentity();
      if (!identity?.email || identity.email.toLowerCase() !== (env.ALLOWED_EMAIL || "").toLowerCase()) {
        return withCors(safeError("This account is not authorized.", 403), cors);
      }
      return withCors(json({ ok: true, service: "TREDO AI Gateway" }), cors);
    }

    if (request.method !== "POST") return withCors(safeError("Method not allowed.", 405), cors);

    // Access must be enabled on this Worker in Cloudflare. Never accept client-supplied identity.
    if (!ctx.access) return withCors(safeError("Authentication required. Open the Worker URL and sign in first.", 401), cors);
    const identity = await ctx.access.getIdentity();
    const email = identity?.email || "";
    if (!email || email.toLowerCase() !== (env.ALLOWED_EMAIL || "").toLowerCase()) {
      return withCors(safeError("This account is not authorized.", 403), cors);
    }

    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== "/v1/messages" && path !== "/v1/responses" && path !== "/v1/images/generations") {
      return withCors(safeError("Not found.", 404), cors);
    }

    if (!(await enforceRateLimit(env, email))) {
      return withCors(safeError("Rate limit reached. Please wait and try again.", 429), cors);
    }

    const maxBytes = path === "/v1/images/generations" ? 2 * 1024 * 1024 : 12 * 1024 * 1024;
    const declaredLength = Number(request.headers.get("Content-Length") || 0);
    if (declaredLength > maxBytes) return withCors(safeError("Request is too large.", 413), cors);

    let body;
    try {
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > maxBytes) return withCors(safeError("Request is too large.", 413), cors);
      body = JSON.parse(raw);
    } catch {
      return withCors(safeError("Invalid JSON request body.", 400), cors);
    }

    if (path === "/v1/messages") {
      if (!env.ANTHROPIC_API_KEY) return withCors(safeError("Anthropic API key is not configured on the Worker.", 503), cors);
      if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) {
        return withCors(safeError("Invalid Claude request.", 400), cors);
      }
      delete body.fallbacks;
      const headers = {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      };
      if (Array.isArray(body.betas) && body.betas.length) headers["anthropic-beta"] = body.betas.join(",");
      delete body.betas;
      const upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", headers, body: JSON.stringify(body)
      });
      return withCors(new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "content-type": upstream.headers.get("content-type") || "application/json",
          "cache-control": "no-store"
        }
      }), cors);
    }

    if (path === "/v1/responses") {
      if (!env.OPENAI_API_KEY) return withCors(safeError("OpenAI API key is not configured on the Worker.", 503), cors);
      if (!body || typeof body.input !== "string" || body.input.length > 18000) {
        return withCors(safeError("Invalid ChatGPT request.", 400), cors);
      }
      const upstream = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", "authorization": `Bearer ${env.OPENAI_API_KEY}` },
        body: JSON.stringify({
          model: body.model || "gpt-4.1",
          instructions: String(body.instructions || "").slice(0, 5000),
          input: body.input,
          max_output_tokens: 2200
        })
      });
      return withCors(new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "content-type": upstream.headers.get("content-type") || "application/json",
          "cache-control": "no-store"
        }
      }), cors);
    }

    if (!env.OPENAI_API_KEY) return withCors(safeError("OpenAI API key is not configured on the Worker.", 503), cors);
    if (!body || typeof body.prompt !== "string" || body.prompt.length > 12000) {
      return withCors(safeError("Invalid image generation request.", 400), cors);
    }
    const upstream = await fetch("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json", "authorization": `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: body.model || "gpt-image-1",
        prompt: body.prompt,
        size: body.size || "1024x1536",
        n: 1
      })
    });
    return withCors(new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") || "application/json",
        "cache-control": "no-store"
      }
    }), cors);
  }
};

export class RateLimiter {
  constructor(ctx) { this.ctx = ctx; }
  async fetch() {
    const now = Date.now();
    const minuteKey = "minute";
    const dayKey = "day";
    const minute = (await this.ctx.storage.get(minuteKey) || []).filter(t => now - t < 60_000);
    const day = (await this.ctx.storage.get(dayKey) || []).filter(t => now - t < 86_400_000);
    if (minute.length >= 20 || day.length >= 500) return new Response("limited", { status: 429 });
    minute.push(now); day.push(now);
    await this.ctx.storage.put(minuteKey, minute);
    await this.ctx.storage.put(dayKey, day);
    return new Response("ok");
  }
}
