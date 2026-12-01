const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function corsHeaders(origin, env) {
  // Comma-separated exact origins; never use a wildcard with credentials.
  const allowedOrigins = new Set([
    ...(env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || "").split(",").map(value => value.trim()).filter(Boolean),
    "https://e00e1a60.tredo-control-preview.pages.dev",
    "https://feature-content-studio.tredo-control-preview.pages.dev"
  ]);
  if (!origin || !allowedOrigins.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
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
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin");
    const cors = corsHeaders(origin, env);

    if (request.method === "OPTIONS") {
      if (!Object.keys(cors).length) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }

    if (origin && !Object.keys(cors).length) return safeError("Origin not allowed.", 403);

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
    if (path !== "/v1/messages" && path !== "/v1/images/generations") {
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
