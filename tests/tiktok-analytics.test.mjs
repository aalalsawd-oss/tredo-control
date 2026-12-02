// TikTok analytics tests. Run: node --test tests/tiktok-analytics.test.mjs
// Real SQLite (node:sqlite) behind a D1-style adapter + mocked TikTok API. No network, no credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";
import { b64urlEncode, encryptToken, syncAllConnected, reportKey, generateDueReports, createReport, runScheduledTikTok } from "../worker/tiktok.js";
import { analyzeComments, buildAccountReport, compareAccounts, goalProgress, engagementRate, rankVideos, analyzeContent, snapshotDelta, aiContext, durationBucket, hashtagsOf } from "../worker/tiktok-analytics.js";

const NOW = new Date("2026-12-02T12:00:00Z");
const d = days => Math.floor((NOW.getTime() - days * 86400000) / 1000);
const mk = (id, daysAgo, views, likes, comments, shares, duration = 20, title = "") => ({ video_id: id, title, description: "", duration, view_count: views, like_count: likes, comment_count: comments, share_count: shares, created_time: d(daysAgo) });
const acct = (id, extra = {}) => ({ id, display_name: id, username: id, label: "", status: "connected", scopes: "user.info.basic,video.list", follower_count: null, last_synced_at: "2026-12-02T10:00:00Z", ...extra });

test("engagement rate is (likes+comments+shares)/views and null without views", () => {
  assert.equal(engagementRate({ view_count: 1000, like_count: 50, comment_count: 10, share_count: 5 }), 6.5);
  assert.equal(engagementRate({ view_count: 0, like_count: 5 }), null);
  assert.equal(engagementRate({ like_count: 5 }), null);
});

test("duration buckets and hashtag extraction (Arabic + Latin)", () => {
  assert.equal(durationBucket(10), "حتى 15 ثانية"); assert.equal(durationBucket(45), "31–60 ثانية"); assert.equal(durationBucket(null), null);
  assert.deepEqual(hashtagsOf({ title: "ذهب #الذهب #Gold", description: "#gold #تداول" }).sort(), ["#gold", "#الذهب", "#تداول"].sort());
});

test("report: totals, window comparison and honest nulls (no followers without stats scope)", () => {
  const videos = [mk("a", 1, 1000, 100, 10, 5), mk("b", 3, 2000, 50, 5, 5), mk("c", 9, 500, 10, 1, 0), mk("d", 12, 1500, 30, 3, 2)];
  const r = buildAccountReport({ account: acct("x"), videos, snapshots: [], period: "weekly", now: NOW });
  assert.equal(r.totals.views, 5000);
  assert.equal(r.totals.tracked_videos, 4);
  assert.equal(r.comparison.videos_posted.current, 2);   // a, b in last 7 days
  assert.equal(r.comparison.videos_posted.previous, 2);  // c, d in days 7-14
  assert.equal(r.comparison.views_on_new_videos.current, 3000);
  assert.equal(r.comparison.views_on_new_videos.previous, 2000);
  assert.equal(r.comparison.views_on_new_videos.delta_pct, 50);
  assert.equal(r.profile.followers, null); assert.equal(r.profile.followers_unavailable, true);
  assert.equal(r.growth.views, null); assert.match(r.growth.note, /لقطات/);
  assert.equal(r.audience.comments_text_available, false);
  assert.match(r.audience.note, /لا يوفّر نصوص التعليقات/);
});

test("top/bottom 5 use views AND engagement, never overlap, and need enough videos", () => {
  const vs = Array.from({ length: 12 }, (_, i) => mk("v" + i, i + 1, 1000 * (i + 1), 10 * (12 - i), 1, 1));
  const r = rankVideos(vs);
  assert.equal(r.top.length, 5); assert.equal(r.bottom.length, 5);
  const ids = new Set([...r.top, ...r.bottom].map(v => v.video_id));
  assert.equal(ids.size, 10);
  assert.equal(rankVideos([mk("one", 1, 10, 1, 0, 0)]).top.length, 0);
});

test("content analysis only crowns groups with >= 2 videos and flags small samples", () => {
  const vs = [mk("1", 1, 1000, 200, 0, 0, 10, "#a"), mk("2", 2, 1000, 180, 0, 0, 12, "#a"), mk("3", 3, 1000, 10, 0, 0, 50, "#b")];
  const c = analyzeContent(vs);
  assert.equal(c.best_duration.name, "حتى 15 ثانية");
  assert.equal(c.best_hashtag.name, "#a");
  assert.equal(c.enough_data, false); assert.match(c.note, /أقل من 6/);
});

test("snapshot deltas: exact baseline, fallback to first snapshot, null with one snapshot", () => {
  const snaps = [{ captured_day: "2026-11-20", total_views: 1000 }, { captured_day: "2026-11-25", total_views: 1500 }, { captured_day: "2026-12-02", total_views: 2600 }];
  const start = new Date("2026-11-25T12:00:00Z").getTime();
  assert.deepEqual(snapshotDelta(snaps, "total_views", start), { value: 1100, baseline_day: "2026-11-25", exact: true });
  const early = snapshotDelta(snaps, "total_views", new Date("2026-11-01").getTime());
  assert.equal(early.exact, false); assert.equal(early.value, 1600);
  assert.equal(snapshotDelta([snaps[0]], "total_views", start).value, null);
  assert.equal(snapshotDelta(snaps, "follower_count", start).value, null);
});

test("decline detection from snapshots flags a real drop", () => {
  const snaps = [
    { captured_day: "2026-11-18", total_views: 0 }, { captured_day: "2026-11-25", total_views: 10000 }, { captured_day: "2026-12-02", total_views: 12000 }
  ];
  const r = buildAccountReport({ account: acct("x"), videos: [mk("a", 1, 100, 1, 0, 0)], snapshots: snaps, period: "weekly", now: NOW });
  assert.equal(r.growth.views, 2000);
  assert.equal(r.comparison.views_gained_all_videos.previous, 10000);
  assert.ok(r.flags.some(f => f.type === "views_drop" && f.severity === "high"));
  assert.ok(r.insights.weaknesses.some(t => /تراجعت/.test(t)));
});

test("account ranking is composite: huge views with poor engagement and no posting does not win", () => {
  const big = buildAccountReport({ account: acct("big"), videos: [mk("b1", 40, 1_000_000, 1000, 10, 1)], snapshots: [], now: NOW });
  const active = buildAccountReport({ account: acct("active"), videos: Array.from({ length: 8 }, (_, i) => mk("a" + i, i * 3 + 1, 20000, 2400, 200, 100)), snapshots: [], now: NOW });
  const cmp = compareAccounts([big, active]);
  assert.equal(cmp.best_overall, "active");
  assert.equal(cmp.most_active, "active");
  assert.equal(cmp.ranking[0].rank, 1);
  assert.equal(cmp.scoring.growth_available, false);
  assert.equal(compareAccounts([big]).best_overall, null); // one account cannot be ranked
});

test("goals: snapshot-based progress, manual goals, and no_data instead of fake numbers", () => {
  const snaps = [{ captured_day: "2026-11-25", total_views: 1000, follower_count: null }, { captured_day: "2026-12-02", total_views: 1800, follower_count: null }];
  const videos = [mk("a", 1, 100, 10, 0, 0), mk("b", 2, 100, 10, 0, 0)];
  const rep = buildAccountReport({ account: acct("x"), videos, snapshots: snaps, now: NOW });
  const g = (metric, target, extra = {}) => goalProgress({ id: "g", account_id: "x", metric, period: "weekly", target, ...extra }, rep, snaps, videos, NOW);
  assert.equal(g("views", 1000).current, 800); assert.equal(g("views", 1000).status, "close");
  assert.equal(g("videos", 2).status, "achieved");
  assert.equal(g("followers", 100).status, "no_data"); assert.match(g("followers", 100).note, /user\.info\.stats/);
  assert.equal(g("manual", 50, { current_value: 20 }).progress_pct, 40);
  assert.equal(g("manual", 50).status, "no_data");
});

test("AI context contains only real numbers, states unavailable data and the API limit", () => {
  const videos = [mk("a", 1, 1000, 100, 10, 5, 20, "ذهب #gold"), mk("b", 2, 800, 40, 4, 1, 20, "#gold")];
  const r = buildAccountReport({ account: acct("hamza"), videos, snapshots: [], now: NOW });
  const text = aiContext({ period: "weekly", reports: [r], comparison: compareAccounts([r]) }, []);
  assert.match(text, /hamza/); assert.match(text, /المتابعون: غير متاح/); assert.match(text, /1800/); assert.match(text, /لا يعطي نصوص التعليقات/);
});

// ---------- integration through the Worker with real SQL ----------
const ORIGIN = "https://gw.example", GH = "https://aalalsawd-oss.github.io";
function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("CREATE TABLE activity_log (id TEXT PRIMARY KEY, owner_email TEXT, entity_type TEXT, entity_id TEXT, action TEXT, details_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  for (const f of ["0004_tiktok_oauth.sql", "0005_tiktok_analytics.sql", "0006_tiktok_comments.sql", "0007_tiktok_reports.sql"]) sqlite.exec(readFileSync(new URL("../worker/migrations/" + f, import.meta.url), "utf8"));
  return { sqlite, prepare(sql) { let a = []; const st = { bind(...x) { a = x; return st; }, async first() { return sqlite.prepare(sql).get(...a) ?? null; }, async all() { return { results: sqlite.prepare(sql).all(...a) }; }, async run() { const r = sqlite.prepare(sql).run(...a); return { meta: { changes: Number(r.changes) } }; } }; return st; } };
}
const KEY = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const env = db => ({ ALLOWED_EMAIL: "owner@example.com", ALLOWED_ORIGIN: GH, TREDO_DB: db, TIKTOK_CLIENT_KEY: "ck", TIKTOK_CLIENT_SECRET: "cs", TIKTOK_REDIRECT_URI: ORIGIN + "/v1/tiktok/public/callback", TIKTOK_TOKEN_ENC_KEY: KEY });
const admin = { access: { getIdentity: async () => ({ email: "owner@example.com" }) } };
const call = (path, e, { method = "GET", body, ctx = admin } = {}) => worker.fetch(new Request(ORIGIN + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { Origin: GH } }), e, ctx);

function seed(db, id, open, videos) {
  db.sqlite.prepare("INSERT INTO tiktok_accounts (id, owner_email, open_id, display_name, username, scopes, status, access_token_enc, refresh_token_enc, access_expires_at) VALUES (?, 'owner@example.com', ?, ?, ?, 'user.info.basic,video.list', 'connected', 'x', 'y', '2099-01-01T00:00:00Z')").run(id, open, id, id);
  for (const v of videos) db.sqlite.prepare("INSERT INTO tiktok_videos (account_id, video_id, title, view_count, like_count, comment_count, share_count, duration, created_time) VALUES (?, ?, ?, ?, ?, ?, ?, 20, ?)").run(id, v.video_id, v.title, v.view_count, v.like_count, v.comment_count, v.share_count, v.created_time);
}

test("analytics route: requires admin, returns per-account reports, ranking and shared goals", async () => {
  const db = makeDb(), e = env(db);
  assert.equal((await call("/v1/tiktok/analytics", e, { ctx: {} })).status, 401);
  seed(db, "acc1", "o1", [mk("a", 1, 1000, 100, 10, 5), mk("b", 2, 500, 5, 0, 0)]);
  seed(db, "acc2", "o2", [mk("c", 1, 300, 60, 6, 3)]);
  const res = await call("/v1/tiktok/analytics?period=weekly", e);
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.reports.length, 2); assert.equal(j.comparison.ranking.length, 2);
  assert.ok(!JSON.stringify(j).includes("access_token"));
  const created = await call("/v1/tiktok/goals", e, { method: "POST", body: { account_id: "acc1", metric: "views", target: 5000, period: "weekly", label: "مشاهدات الأسبوع" } });
  assert.equal(created.status, 201);
  assert.equal((await call("/v1/tiktok/goals", e, { method: "POST", body: { account_id: "nope", metric: "views", target: 1 } })).status, 404);
  assert.equal((await call("/v1/tiktok/goals", e, { method: "POST", body: { account_id: "acc1", metric: "bogus", target: 1 } })).status, 400);
  assert.equal((await call("/v1/tiktok/goals", e, { method: "POST", body: { account_id: "acc1", metric: "views", target: -3 } })).status, 400);
  const j2 = await (await call("/v1/tiktok/analytics", e)).json();
  assert.equal(j2.goals.length, 1); assert.equal(j2.goals[0].status, "no_data");
  const gid = (await (await call("/v1/tiktok/goals", e)).json()).goals[0].id;
  assert.equal((await call("/v1/tiktok/goals/" + gid + "/delete", e, { method: "POST", body: {} })).status, 200);
  assert.equal((await (await call("/v1/tiktok/goals", e)).json()).goals.length, 0);
  const rep = await (await call("/v1/tiktok/accounts/acc1/report?period=monthly", e)).json();
  assert.equal(rep.report.period, "monthly"); assert.equal(rep.report.totals.tracked_videos, 2);
  assert.equal((await call("/v1/tiktok/accounts/missing/report", e)).status, 404);
  const ai = await (await call("/v1/tiktok/ai-context", e)).json();
  assert.match(ai.text, /acc1/); assert.match(ai.text, /acc2/);
});

test("sync stores daily snapshots (re-sync same day overwrites), paginates videos, and growth appears across days", async () => {
  const db = makeDb(), e = env(db);
  seed(db, "acc1", "o1", []);
  db.sqlite.prepare("UPDATE tiktok_accounts SET access_token_enc = ?, refresh_token_enc = ?").run(await encryptToken(e, "act.A"), await encryptToken(e, "rft.R"));
  const real = globalThis.fetch; let page = 0, views = 100;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); const r = o => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    if (u.includes("/user/info/")) return r({ data: { user: { open_id: "o1", display_name: "acc1" } } });
    if (u.includes("/video/list/")) {
      const body = JSON.parse(init.body || "{}"); page = body.cursor ? 2 : 1;
      return page === 1 ? r({ data: { videos: [{ id: "v1", title: "one", view_count: views, like_count: 10, comment_count: 1, share_count: 1, create_time: d(1), duration: 15 }], has_more: true, cursor: 99 } })
        : r({ data: { videos: [{ id: "v2", title: "two", view_count: views, like_count: 20, comment_count: 2, share_count: 2, create_time: d(2), duration: 30 }], has_more: false, cursor: 0 } });
    }
    return r({});
  };
  try {
    const res = await call("/v1/tiktok/accounts/acc1/sync", e, { method: "POST", body: {} });
    assert.equal(res.status, 200); assert.equal((await res.json()).videos, 2);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_videos").get().n, 2);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_account_snapshots").get().n, 1);
    assert.equal(db.sqlite.prepare("SELECT total_views v FROM tiktok_account_snapshots").get().v, 200);
    views = 150; await call("/v1/tiktok/accounts/acc1/sync", e, { method: "POST", body: {} });
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_account_snapshots").get().n, 1);  // same day -> overwritten
    assert.equal(db.sqlite.prepare("SELECT total_views v FROM tiktok_account_snapshots").get().v, 300);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM tiktok_video_snapshots").get().n, 2);
    db.sqlite.prepare("UPDATE tiktok_account_snapshots SET captured_day = '2026-11-20', total_views = 100").run(); // pretend an older snapshot
    await call("/v1/tiktok/accounts/acc1/sync", e, { method: "POST", body: {} });
    const rep = (await (await call("/v1/tiktok/accounts/acc1/report?period=monthly", e)).json()).report;
    assert.equal(rep.growth.views, 200);
    const all = await call("/v1/tiktok/sync-all", e, { method: "POST", body: {} });
    assert.equal((await all.json()).results[0].ok, true);
  } finally { globalThis.fetch = real; }
});

test("accounts with no videos: no crash, no fake winner, honest explanation", () => {
  const rs = ["a", "b"].map(id => buildAccountReport({ account: acct(id), videos: [], snapshots: [], now: NOW }));
  const cmp = compareAccounts(rs);
  assert.equal(cmp.best_overall, null); assert.equal(cmp.most_active, null);
  assert.ok(rs[0].insights.weaknesses[0].includes("لم يُرجع TikTok أي فيديو"));
  assert.equal(rs[0].videos.top.length, 0); assert.equal(rs[0].totals.engagement_rate, null);
});

test("cron sync is throttled: recently synced accounts are skipped, stale ones are synced", async () => {
  const db = makeDb(), e = env(db);
  seed(db, "fresh", "o1", []); seed(db, "stale", "o2", []);
  for (const id of ["fresh", "stale"]) db.sqlite.prepare("UPDATE tiktok_accounts SET access_token_enc = ?, refresh_token_enc = ? WHERE id = ?").run(await encryptToken(e, "act.A"), await encryptToken(e, "rft.R"), id);
  db.sqlite.prepare("UPDATE tiktok_accounts SET last_synced_at = CURRENT_TIMESTAMP WHERE id = 'fresh'").run(); // D1 CURRENT_TIMESTAMP format ("YYYY-MM-DD HH:MM:SS")
  db.sqlite.prepare("UPDATE tiktok_accounts SET last_synced_at = ? WHERE id = 'stale'").run(new Date(Date.now() - 13 * 3600000).toISOString().replace("T", " ").slice(0, 19));
  const real = globalThis.fetch; let videoCalls = 0;
  globalThis.fetch = async url => { const u = String(url); if (u.includes("/video/list/")) videoCalls++; return new Response(JSON.stringify(u.includes("/user/info/") ? { data: { user: { open_id: "x" } } } : { data: { videos: [], has_more: false } }), { status: 200, headers: { "content-type": "application/json" } }); };
  try { const out = await syncAllConnected(e); assert.equal(out.synced, 1); assert.equal(videoCalls, 1); } finally { globalThis.fetch = real; }
});

test("comment analysis: repeated questions, sentiment, topics, ideas; honest about size/source", () => {
  const cs = ["شلون ابدي بالتداول؟", "شلون ابدي بالتداول", "شنو افضل منصة؟", "ممتاز يعطيك العافية", "نصاب وكذاب", "شكراً مفيد جداً", "الذهب نازل اليوم", "الذهب صاعد", "وين الرابط", "ما شاء الله 🔥"];
  const a = analyzeComments(cs);
  assert.equal(a.total, 10); assert.equal(a.enough_data, false); assert.match(a.note, /ليست|لم تأتِ من TikTok/);
  assert.equal(a.questions[0].count, 2); assert.match(a.questions[0].text, /شلون ابدي/);
  assert.equal(a.sentiment.negative, 1); assert.ok(a.sentiment.positive >= 3);
  assert.ok(a.topics.some(t => t.word === "الذهب" && t.count === 2));
  assert.ok(a.ideas[0].startsWith("فيديو يجاوب")); assert.equal(a.needs_attention.length, 1);
  assert.equal(analyzeComments([]).total, 0);
});

test("comment import route: dedupes, limits, isolates by account/owner, feeds AI context, can be cleared", async () => {
  const db = makeDb(), e = env(db);
  seed(db, "acc1", "o1", [mk("a", 1, 100, 1, 0, 0)]);
  db.sqlite.prepare("INSERT INTO tiktok_accounts (id, owner_email, open_id, display_name, scopes, status) VALUES ('other','someone@else.com','o9','x','', 'connected')").run();
  assert.equal((await call("/v1/tiktok/comments/import", e, { method: "POST", body: { account_id: "acc1", text: "" } })).status, 400);
  assert.equal((await call("/v1/tiktok/comments/import", e, { method: "POST", body: { account_id: "other", text: "hello there" } })).status, 404);
  const r1 = await (await call("/v1/tiktok/comments/import", e, { method: "POST", body: { account_id: "acc1", text: "شلون ابدي؟\nشلون ابدي؟\nممتاز\nنصاب" } })).json();
  assert.equal(r1.received, 4); assert.equal(r1.added, 3); assert.equal(r1.duplicates, 1);
  const again = await (await call("/v1/tiktok/comments/import", e, { method: "POST", body: { account_id: "acc1", text: "ممتاز\nجديد تماماً" } })).json();
  assert.equal(again.added, 1);
  const an = await (await call("/v1/tiktok/comments/analysis?account_id=acc1", e)).json();
  assert.equal(an.source, "manual_import"); assert.equal(an.analysis.total, 4);
  assert.equal((await call("/v1/tiktok/comments/analysis?account_id=other", e)).status, 404);
  const ai = await (await call("/v1/tiktok/ai-context", e)).json();
  assert.match(ai.text, /تعليقات مستوردة يدوياً/); assert.match(ai.text, /ليست من TikTok API/);
  const cleared = await (await call("/v1/tiktok/comments/clear", e, { method: "POST", body: { account_id: "acc1" } })).json();
  assert.equal(cleared.deleted, 4);
  assert.equal((await (await call("/v1/tiktok/comments/analysis?account_id=acc1", e)).json()).analysis.total, 0);
  assert.equal((await call("/v1/tiktok/comments/import", e, { method: "POST", body: { account_id: "acc1", text: "x" } })).status, 400); // too short
});

test("report keys: daily date, weekly = Monday of the week, monthly = YYYY-MM", () => {
  assert.equal(reportKey("daily", new Date("2026-12-02T10:00:00Z")), "2026-12-02");
  assert.equal(reportKey("weekly", new Date("2026-12-02T10:00:00Z")), "2026-11-30"); // Wednesday -> Monday
  assert.equal(reportKey("weekly", new Date("2026-12-06T23:00:00Z")), "2026-11-30"); // Sunday
  assert.equal(reportKey("monthly", new Date("2026-12-02T10:00:00Z")), "2026-12");
});

test("automatic reports: generated once per period, approvals recorded, approved plan reaches the assistant", async () => {
  const db = makeDb(), e = env(db);
  seed(db, "acc1", "o1", [mk("a", 1, 1000, 100, 10, 5), mk("b", 2, 500, 5, 0, 0)]);
  const wed = new Date("2026-12-02T10:00:00Z");
  const first = await generateDueReports(e, wed);
  assert.equal(first.created, 3);                                   // nothing existed yet -> all three periods
  assert.equal((await generateDueReports(e, wed)).created, 0);      // idempotent
  assert.equal((await generateDueReports(e, new Date("2026-12-03T10:00:00Z"))).created, 1); // next day: only daily (not Monday, not the 1st)
  assert.equal((await generateDueReports(e, new Date("2026-12-07T10:00:00Z"))).created, 2); // Monday: daily + weekly
  const list = await (await call("/v1/tiktok/reports", e)).json();
  assert.equal(list.pending, 6); assert.equal(list.reports[0].status, "pending"); assert.ok(list.reports[0].headline.accounts === 1);
  assert.ok(!JSON.stringify(list).includes("overview"));            // list stays light
  const weekly = list.reports.find(r => r.period === "weekly");
  const full = await (await call("/v1/tiktok/reports/" + weekly.id, e)).json();
  assert.equal(full.report.overview.reports.length, 1);
  assert.equal((await call("/v1/tiktok/reports/" + weekly.id + "/decision", e, { method: "POST", body: { decision: "maybe" } })).status, 400);
  assert.equal((await call("/v1/tiktok/reports/nope", e)).status, 404);
  const ok = await call("/v1/tiktok/reports/" + weekly.id + "/decision", e, { method: "POST", body: { decision: "approve", note: "تمام" } });
  assert.equal((await ok.json()).status, "approved");
  const row = db.sqlite.prepare("SELECT status, decision_note FROM tiktok_reports WHERE id = ?").get(weekly.id);
  assert.equal(row.status, "approved"); assert.equal(row.decision_note, "تمام");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM activity_log WHERE action = 'tiktok_report_approved'").get().n, 1);
  const ai = await (await call("/v1/tiktok/ai-context", e)).json();
  assert.match(ai.text, /الخطة الأسبوعية التي وافق عليها المدير/);
  const manual = await (await call("/v1/tiktok/reports/generate", e, { method: "POST", body: { period: "daily" } })).json();
  assert.equal(manual.created, false);                              // already exists for today? (today key differs) -> check below
});

test("scheduled run syncs (throttled) then generates; owners are isolated; no accounts -> no reports", async () => {
  const db = makeDb(), e = env(db);
  assert.equal((await generateDueReports(e, NOW)).created, 0);
  assert.equal(await createReport(db, "owner@example.com", "daily", NOW), null);
  seed(db, "acc1", "o1", [mk("a", 1, 100, 1, 0, 0)]);
  db.sqlite.prepare("INSERT INTO tiktok_accounts (id, owner_email, open_id, display_name, scopes, status) VALUES ('x','other@x.com','o9','x','', 'connected')").run();
  db.sqlite.prepare("UPDATE tiktok_accounts SET last_synced_at = CURRENT_TIMESTAMP").run();
  const out = await runScheduledTikTok(e);
  assert.ok(out.reports.created >= 3);
  const owners = db.sqlite.prepare("SELECT DISTINCT owner_email FROM tiktok_reports").all().map(r => r.owner_email).sort();
  assert.deepEqual(owners, ["other@x.com", "owner@example.com"]);
  const mine = await (await call("/v1/tiktok/reports", e)).json();
  assert.ok(mine.reports.every(r => r.headline.accounts === 1));
});
