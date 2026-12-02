// TREDO Control: TikTok analytics. Pure functions (no I/O) so they can be unit-tested and reused by the AI context.
//
// RULES
//  - Only real numbers that came from the TikTok Display API (stored in D1) are used. Nothing is estimated or invented.
//  - Anything TikTok does not provide with the granted scopes (followers without user.info.stats, comment TEXT, shares of
//    old videos, watch time, audience demographics) is reported as `null` / "unavailable", never as 0 or a guess.
//  - Views alone are never used to rank accounts: the account score mixes engagement, average views per video,
//    posting consistency and growth.

export const TZ_OFFSET_HOURS = 3; // Asia/Baghdad, used only to label posting hours/weekdays
const DAY = 86400000;
const PERIOD_DAYS = { daily: 1, weekly: 7, monthly: 30 };
export const PERIODS = Object.keys(PERIOD_DAYS);

const num = v => (Number.isFinite(Number(v)) && v !== null && v !== undefined && v !== "" ? Number(v) : 0);
const has = v => v !== null && v !== undefined && Number.isFinite(Number(v));
const round = (v, d = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const pct = (a, b) => (b > 0 ? (a / b) * 100 : null);
const day = d => new Date(d).toISOString().slice(0, 10);
const median = arr => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export function periodDays(period) { return PERIOD_DAYS[period] || 7; }
export function createdMs(v) { return num(v.created_time) * 1000; }
export function interactions(v) { return num(v.like_count) + num(v.comment_count) + num(v.share_count); }
/** Engagement rate in percent: (likes + comments + shares) / views. null when there are no views. */
export function engagementRate(v) { return pct(interactions(v), num(v.view_count)); }

export function sumVideos(videos) {
  const t = { videos: videos.length, views: 0, likes: 0, comments: 0, shares: 0 };
  for (const v of videos) { t.views += num(v.view_count); t.likes += num(v.like_count); t.comments += num(v.comment_count); t.shares += num(v.share_count); }
  t.engagement_rate = round(pct(t.likes + t.comments + t.shares, t.views));
  t.avg_views = t.videos ? round(t.views / t.videos, 1) : null;
  return t;
}

export function windowOf(period, now = new Date()) {
  const days = periodDays(period);
  const end = new Date(now).getTime();
  return { days, start: end - days * DAY, end, prevStart: end - 2 * days * DAY, prevEnd: end - days * DAY };
}
export const inRange = (v, from, to) => { const t = createdMs(v); return t >= from && t < to; };

function changeOf(cur, prev) {
  if (!has(cur) || !has(prev)) return { current: has(cur) ? cur : null, previous: has(prev) ? prev : null, delta: null, delta_pct: null };
  return { current: cur, previous: prev, delta: round(cur - prev), delta_pct: prev > 0 ? round(((cur - prev) / prev) * 100, 1) : null };
}

// ---------- content analysis ----------
export function hashtagsOf(video) {
  const text = (video.title || "") + " " + (video.description || "");
  return [...new Set((text.match(/#[\p{L}\p{N}_]+/gu) || []).map(h => h.toLowerCase()))];
}
export function durationBucket(seconds) {
  if (!has(seconds)) return null;
  const s = num(seconds);
  if (s <= 15) return "حتى 15 ثانية";
  if (s <= 30) return "16–30 ثانية";
  if (s <= 60) return "31–60 ثانية";
  return "أكثر من 60 ثانية";
}
const WEEKDAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
function localParts(video) {
  const d = new Date(createdMs(video) + TZ_OFFSET_HOURS * 3600000);
  return { weekday: WEEKDAYS[d.getUTCDay()], hour: d.getUTCHours() };
}
function hourBand(h) {
  if (h < 6) return "ليلاً (12–6 ص)";
  if (h < 12) return "صباحاً (6–12 ظ)";
  if (h < 18) return "عصراً (12–6 م)";
  return "مساءً (6–12 م)";
}

function groupStats(videos) {
  const t = sumVideos(videos);
  return { count: t.videos, avg_views: t.avg_views, engagement_rate: t.engagement_rate, total_views: t.views };
}
function groupBy(videos, keysOf) {
  const map = new Map();
  for (const v of videos) for (const k of keysOf(v)) { if (!k) continue; if (!map.has(k)) map.set(k, []); map.get(k).push(v); }
  return map;
}
/** A group "wins" only with >= minCount videos. Winner is chosen by engagement rate, ties by average views. */
function bestGroup(map, minCount = 2) {
  const rows = [...map.entries()].map(([name, vs]) => ({ name, ...groupStats(vs) }));
  const eligible = rows.filter(r => r.count >= minCount && has(r.engagement_rate));
  eligible.sort((a, b) => (b.engagement_rate - a.engagement_rate) || (num(b.avg_views) - num(a.avg_views)));
  return { rows: rows.sort((a, b) => b.count - a.count), best: eligible[0] || null };
}

export function analyzeContent(videos) {
  const byDuration = bestGroup(groupBy(videos, v => [durationBucket(v.duration)]));
  const byTag = bestGroup(groupBy(videos, v => hashtagsOf(v)));
  const byBand = bestGroup(groupBy(videos, v => (createdMs(v) ? [hourBand(localParts(v).hour)] : [])));
  const byDay = bestGroup(groupBy(videos, v => (createdMs(v) ? [localParts(v).weekday] : [])));
  return {
    sample_size: videos.length,
    enough_data: videos.length >= 6,
    by_duration: byDuration.rows, best_duration: byDuration.best,
    by_hashtag: byTag.rows.filter(r => r.count >= 2).slice(0, 10), best_hashtag: byTag.best,
    by_time_band: byBand.rows, best_time_band: byBand.best,
    by_weekday: byDay.rows, best_weekday: byDay.best,
    note: videos.length < 6 ? "عدد الفيديوهات قليل (أقل من 6)، أي نمط يظهر هنا مؤشر أولي وليس نتيجة مؤكدة." : "التحليل على الفيديوهات التي استطاعت TikTok API إرجاعها لهذا الحساب."
  };
}

// ---------- video ranking ----------
function percentileRanks(values) {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(values.length).fill(0);
  order.forEach(([, i], rank) => { out[i] = values.length > 1 ? rank / (values.length - 1) : 0.5; });
  return out;
}
export function rankVideos(videos) {
  const views = percentileRanks(videos.map(v => num(v.view_count)));
  const eng = percentileRanks(videos.map(v => num(engagementRate(v))));
  const scored = videos.map((v, i) => ({
    video_id: v.video_id, title: v.title || v.description || "", share_url: v.share_url || "", cover_image_url: v.cover_image_url || "",
    created_time: v.created_time ?? null, duration: v.duration ?? null,
    views: num(v.view_count), likes: num(v.like_count), comments: num(v.comment_count), shares: num(v.share_count),
    engagement_rate: round(engagementRate(v)), score: round((views[i] * 0.5 + eng[i] * 0.5) * 100, 1)
  })).sort((a, b) => b.score - a.score || b.views - a.views);
  const k = Math.min(5, Math.floor(scored.length / 2));
  return { top: scored.slice(0, k), bottom: k ? scored.slice(-k).reverse() : [], all: scored, note: scored.length < 2 ? "تحتاج فيديوهين على الأقل للترتيب." : null };
}

// ---------- snapshots ----------
function snapshotNear(snaps, targetMs, mode) {
  // snaps ascending by captured_day. mode "onOrBefore" or "onOrAfter".
  const t = day(targetMs);
  if (mode === "onOrBefore") { let r = null; for (const s of snaps) { if (s.captured_day <= t) r = s; else break; } return r; }
  return snaps.find(s => s.captured_day >= t) || null;
}
/** Lifetime-total change over a window from daily snapshots. Uses the closest snapshot at/before the window start. */
export function snapshotDelta(snaps, field, startMs) {
  if (!snaps.length) return { value: null, baseline_day: null, exact: false };
  const latest = snaps[snaps.length - 1];
  if (!has(latest[field])) return { value: null, baseline_day: null, exact: false };
  let base = snapshotNear(snaps, startMs, "onOrBefore"), exact = true;
  if (!base) { base = snaps.find(s => has(s[field])) || null; exact = false; }
  if (!base || !has(base[field]) || base.captured_day === latest.captured_day) return { value: null, baseline_day: base ? base.captured_day : null, exact };
  return { value: num(latest[field]) - num(base[field]), baseline_day: base.captured_day, exact };
}

// ---------- per-account report ----------
export function buildAccountReport({ account, videos, snapshots = [], period = "weekly", now = new Date() }) {
  const w = windowOf(period, now);
  const vids = videos.filter(v => v.video_id);
  const cur = vids.filter(v => inRange(v, w.start, w.end + 1));
  const prev = vids.filter(v => inRange(v, w.prevStart, w.prevEnd));
  const totals = sumVideos(vids), curT = sumVideos(cur), prevT = sumVideos(prev);
  const last30 = vids.filter(v => inRange(v, w.end - 30 * DAY, w.end + 1));
  const perWeek = round(last30.length / (30 / 7), 1);
  const lastPost = vids.reduce((m, v) => Math.max(m, createdMs(v)), 0);
  const daysSincePost = lastPost ? Math.floor((w.end - lastPost) / DAY) : null;
  const snaps = [...snapshots].sort((a, b) => (a.captured_day < b.captured_day ? -1 : 1));

  const dViews = snapshotDelta(snaps, "total_views", w.start);
  const dLikes = snapshotDelta(snaps, "total_likes", w.start);
  const dComments = snapshotDelta(snaps, "total_comments", w.start);
  const dShares = snapshotDelta(snaps, "total_shares", w.start);
  const dFollowers = snapshotDelta(snaps, "follower_count", w.start);
  const prevWindowViews = (() => {
    const a = snapshotNear(snaps, w.prevStart, "onOrBefore"), b = snapshotNear(snaps, w.prevEnd, "onOrBefore");
    return a && b && a.captured_day !== b.captured_day ? num(b.total_views) - num(a.total_views) : null;
  })();

  const content = analyzeContent(vids);
  const ranking = rankVideos(vids);
  const audience = audienceProxy(vids);

  const report = {
    account: { id: account.id, name: account.display_name || account.username || account.label || "حساب TikTok", username: account.username || "", label: account.label || "", status: account.status, avatar_url: account.avatar_url || "", last_synced_at: account.last_synced_at || null },
    period, period_days: w.days, generated_at: new Date(w.end).toISOString(),
    scopes: String(account.scopes || "").split(",").filter(Boolean),
    profile: {
      followers: has(account.follower_count) ? num(account.follower_count) : null,
      following: has(account.following_count) ? num(account.following_count) : null,
      likes_total: has(account.likes_count) ? num(account.likes_count) : null,
      video_count: has(account.video_count) ? num(account.video_count) : null,
      followers_unavailable: !has(account.follower_count)
    },
    totals: { ...totals, tracked_videos: vids.length },
    engagement_rate: totals.engagement_rate,
    activity: { videos_last_30d: last30.length, videos_per_week: perWeek, last_post_days_ago: daysSincePost },
    growth: {
      followers: dFollowers.value, views: dViews.value, likes: dLikes.value, comments: dComments.value, shares: dShares.value,
      baseline_day: dViews.baseline_day || dFollowers.baseline_day, baseline_exact: dViews.exact,
      note: snaps.length < 2 ? "لا توجد لقطات كافية بعد لحساب النمو. تتراكم لقطة يومية مع كل مزامنة." : (dViews.exact ? null : "النمو محسوب من أول لقطة متوفرة وليس من بداية الفترة.")
    },
    comparison: {
      videos_posted: changeOf(curT.videos, prevT.videos),
      views_on_new_videos: changeOf(curT.views, prevT.views),
      likes_on_new_videos: changeOf(curT.likes, prevT.likes),
      comments_on_new_videos: changeOf(curT.comments, prevT.comments),
      shares_on_new_videos: changeOf(curT.shares, prevT.shares),
      engagement_rate_new_videos: changeOf(curT.engagement_rate, prevT.engagement_rate),
      views_gained_all_videos: changeOf(dViews.value, prevWindowViews),
      note: "المقارنة على الفيديوهات المنشورة داخل كل فترة (حسب تاريخ النشر). «اكتساب المشاهدات» يعتمد على اللقطات اليومية."
    },
    videos: { top: ranking.top, bottom: ranking.bottom, note: ranking.note },
    content, audience
  };
  report.flags = flagsOf(report);
  report.insights = insightsOf(report, median(vids.map(v => num(engagementRate(v))).filter(x => x > 0)));
  return report;
}

function audienceProxy(videos) {
  const rows = videos.filter(v => num(v.view_count) > 0 && num(v.comment_count) > 0)
    .map(v => ({ video_id: v.video_id, title: v.title || v.description || "", comments: num(v.comment_count), views: num(v.view_count), comment_rate: round(pct(num(v.comment_count), num(v.view_count)), 3), share_url: v.share_url || "" }))
    .sort((a, b) => b.comment_rate - a.comment_rate).slice(0, 5);
  return {
    comments_text_available: false,
    note: "TikTok API الرسمي (Login Kit + Display API) لا يوفّر نصوص التعليقات ولا ديموغرافيا الجمهور، لذلك لا يمكن تصنيف المشاعر ولا استخراج الأسئلة المتكررة منها ولم نُنشئ أي بيانات بديلة. المتاح فعلياً هو عدد التعليقات لكل فيديو.",
    alternative: "لتحليل الأسئلة والمشاعر: استورد التعليقات يدوياً من قسم «تعليقات الجمهور (استيراد يدوي)» أسفل هذه الصفحة. يُحلَّل المستورد فقط ويُذكر دائماً أنه ليس من TikTok API.",
    most_discussed_videos: rows
  };
}

function flagsOf(r) {
  const flags = [];
  const v = r.comparison.views_on_new_videos, g = r.comparison.views_gained_all_videos, e = r.comparison.engagement_rate_new_videos;
  const dropViews = (c) => has(c.delta_pct) && c.delta_pct <= -20 && num(c.previous) > 0;
  if (dropViews(g)) flags.push({ type: "views_drop", severity: "high", text: "المشاهدات المكتسبة تراجعت " + Math.abs(g.delta_pct) + "% عن الفترة السابقة." });
  else if (dropViews(v)) flags.push({ type: "views_drop", severity: "medium", text: "مشاهدات الفيديوهات الجديدة تراجعت " + Math.abs(v.delta_pct) + "% عن الفترة السابقة." });
  if (has(e.delta_pct) && e.delta_pct <= -20 && num(e.previous) > 0) flags.push({ type: "engagement_drop", severity: "medium", text: "معدل التفاعل نزل " + Math.abs(e.delta_pct) + "% عن الفترة السابقة." });
  if (r.activity.last_post_days_ago !== null && r.activity.last_post_days_ago >= 7) flags.push({ type: "inactive", severity: "medium", text: "آخر فيديو قبل " + r.activity.last_post_days_ago + " يوماً." });
  if (r.account.status !== "connected") flags.push({ type: "connection", severity: "high", text: "الحساب غير متصل (" + r.account.status + ")، لن تتحدث بياناته حتى إعادة الربط." });
  return flags;
}

function insightsOf(r, medianEngagement) {
  const strengths = [], weaknesses = [], opportunities = [], next_week = [];
  const c = r.content;
  if (c.best_duration && c.enough_data) strengths.push("أفضل تفاعل عند الفيديوهات بمدة «" + c.best_duration.name + "» (" + c.best_duration.engagement_rate + "% من " + c.best_duration.count + " فيديو).");
  if (c.best_hashtag && c.enough_data) strengths.push("الوسم " + c.best_hashtag.name + " مرتبط بأعلى تفاعل (" + c.best_hashtag.engagement_rate + "% من " + c.best_hashtag.count + " فيديو).");
  if (c.best_time_band && c.enough_data) opportunities.push("الفيديوهات المنشورة «" + c.best_time_band.name + "» حققت أعلى تفاعل (بتوقيت بغداد).");
  if (r.videos.top[0]) strengths.push("أقوى فيديو: «" + (r.videos.top[0].title || r.videos.top[0].video_id).slice(0, 60) + "» بـ " + r.videos.top[0].views.toLocaleString("en") + " مشاهدة وتفاعل " + r.videos.top[0].engagement_rate + "%.");
  if (!r.totals.tracked_videos) weaknesses.push("لم يُرجع TikTok أي فيديو لهذا الحساب بعد (الحساب لم ينشر فيديوهات عامة، أو بيئة Sandbox تعيد قائمة فارغة). لا يمكن تحليل المحتوى قبل ظهور فيديوهات.");
  else if (r.activity.videos_per_week !== null && r.activity.videos_per_week < 2) weaknesses.push("وتيرة النشر منخفضة: " + r.activity.videos_per_week + " فيديو أسبوعياً خلال آخر 30 يوماً.");
  if (r.activity.last_post_days_ago !== null && r.activity.last_post_days_ago >= 7) weaknesses.push("لا يوجد نشر منذ " + r.activity.last_post_days_ago + " يوماً.");
  for (const f of r.flags) if (f.type === "views_drop" || f.type === "engagement_drop") weaknesses.push(f.text);
  const lowEng = r.videos.bottom.filter(v => has(v.engagement_rate) && medianEngagement && v.engagement_rate < medianEngagement * 0.5);
  if (lowEng.length) weaknesses.push(lowEng.length + " من أضعف الفيديوهات تفاعلها أقل من نصف وسيط الحساب (" + round(medianEngagement) + "%).");
  const cm = r.audience.most_discussed_videos[0];
  if (cm) opportunities.push("أكثر فيديو يثير التعليقات نسبةً لمشاهداته: «" + (cm.title || cm.video_id).slice(0, 60) + "». افتح تعليقاته يدوياً وحوّل الأسئلة لفيديوهات جديدة.");
  if (r.profile.followers_unavailable) opportunities.push("عدد المتابعين غير متاح لأن صلاحية user.info.stats غير مفعّلة. تفعيلها (بعد موافقة TikTok) يفتح نمو المتابعين.");

  const target = Math.max(2, Math.ceil(num(r.activity.videos_per_week)) + (num(r.activity.videos_per_week) < 3 ? 1 : 0));
  next_week.push("انشر " + target + " فيديو على الأقل هذا الأسبوع" + (r.activity.videos_per_week !== null ? " (الحالي " + r.activity.videos_per_week + " أسبوعياً)." : "."));
  if (c.best_duration && c.enough_data) next_week.push("اجعل أغلب الفيديوهات بمدة «" + c.best_duration.name + "».");
  if (c.best_hashtag && c.enough_data) next_week.push("كرّر الوسم " + c.best_hashtag.name + " في فيديوهين على الأقل.");
  if (c.best_weekday && c.enough_data) next_week.push("جرّب النشر يوم " + c.best_weekday.name + " (الأعلى تفاعلاً حتى الآن).");
  if (r.videos.bottom[0] && r.videos.bottom.length >= 3) next_week.push("لا تكرر شكل الفيديو الأضعف: «" + (r.videos.bottom[0].title || r.videos.bottom[0].video_id).slice(0, 50) + "».");
  if (!c.enough_data) next_week.push("البيانات الحالية قليلة؛ انشر وزامن أسبوعاً كاملاً قبل الاعتماد على الأنماط.");
  return { strengths, weaknesses, opportunities, next_week };
}

// ---------- goals ----------
export const GOAL_METRICS = {
  followers: "المتابعون (زيادة)", views: "المشاهدات المكتسبة", likes: "الإعجابات المكتسبة", comments: "التعليقات المكتسبة", shares: "المشاركات المكتسبة",
  engagement_rate: "معدل التفاعل % (فيديوهات الفترة)", videos: "عدد الفيديوهات المنشورة", manual: "هدف يدوي (زيارات/أعضاء القناة)"
};
export function goalProgress(goal, report, snapshots = [], videos = [], now = new Date()) {
  const days = goal.period === "monthly" ? 30 : 7;
  const w = windowOf(goal.period === "monthly" ? "monthly" : "weekly", now);
  const snaps = [...snapshots].sort((a, b) => (a.captured_day < b.captured_day ? -1 : 1));
  const target = num(goal.target);
  let current = null, note = null;
  const field = { followers: "follower_count", views: "total_views", likes: "total_likes", comments: "total_comments", shares: "total_shares" }[goal.metric];
  if (field) {
    const d = snapshotDelta(snaps, field, w.start);
    current = d.value;
    if (current === null) note = goal.metric === "followers" && report?.profile?.followers_unavailable ? "المتابعون غير متاحون (صلاحية user.info.stats)." : "لا توجد لقطات كافية بعد.";
    else if (!d.exact) note = "محسوب من أول لقطة متوفرة (" + d.baseline_day + ").";
  } else if (goal.metric === "videos") current = videos.filter(v => inRange(v, w.start, w.end + 1)).length;
  else if (goal.metric === "engagement_rate") { const t = sumVideos(videos.filter(v => inRange(v, w.start, w.end + 1))); current = t.videos ? t.engagement_rate : null; if (current === null) note = "لا فيديوهات منشورة بهذه الفترة."; }
  else if (goal.metric === "manual") { current = has(goal.current_value) ? num(goal.current_value) : null; note = "قيمة يدوية؛ لا مصدر لها في TikTok API."; }
  const progress = current !== null && target > 0 ? round((current / target) * 100, 1) : null;
  const status = progress === null ? "no_data" : progress >= 100 ? "achieved" : progress >= 70 ? "close" : "behind";
  return { id: goal.id, account_id: goal.account_id, metric: goal.metric, metric_label: GOAL_METRICS[goal.metric] || goal.metric, label: goal.label || "", period: goal.period, period_days: days, target, current: current === null ? null : round(current), progress_pct: progress, status, note };
}

// ---------- cross-account comparison ----------
/** Composite score 0-100. Weights: engagement 35, avg views per video 25, posting consistency 20, growth 20 (growth weight
 *  is redistributed when no account has growth data yet). Each component is relative to the best account (max-normalised). */
export function compareAccounts(reports) {
  const rows = reports.map(r => ({
    id: r.account.id, name: r.account.name, username: r.account.username, status: r.account.status,
    engagement_rate: has(r.totals.engagement_rate) ? r.totals.engagement_rate : null, avg_views: r.totals.avg_views,
    videos_last_30d: r.activity.videos_last_30d, videos_per_week: r.activity.videos_per_week,
    total_views: r.totals.views, tracked_videos: r.totals.tracked_videos,
    growth_views: r.growth.views, growth_followers: r.growth.followers, flags: r.flags
  }));
  const maxOf = k => Math.max(0, ...rows.map(r => num(r[k])));
  const mEng = maxOf("engagement_rate"), mAvg = maxOf("avg_views"), mAct = maxOf("videos_last_30d"), mGrowth = Math.max(0, ...rows.map(r => num(r.growth_views)));
  const hasGrowth = rows.some(r => has(r.growth_views));
  const wts = hasGrowth ? { e: 35, a: 25, c: 20, g: 20 } : { e: 44, a: 31, c: 25, g: 0 };
  for (const r of rows) {
    const comp = { engagement: mEng ? num(r.engagement_rate) / mEng : 0, avg_views: mAvg ? num(r.avg_views) / mAvg : 0, consistency: mAct ? num(r.videos_last_30d) / mAct : 0, growth: mGrowth ? Math.max(0, num(r.growth_views)) / mGrowth : 0 };
    r.score = rows.length < 2 ? null : round(comp.engagement * wts.e + comp.avg_views * wts.a + comp.consistency * wts.c + comp.growth * wts.g, 1);
    r.score_parts = comp;
  }
  const ranked = [...rows].sort((a, b) => num(b.score) - num(a.score) || num(b.engagement_rate) - num(a.engagement_rate));
  ranked.forEach((r, i) => { r.rank = i + 1; });
  const mostActive = [...rows].sort((a, b) => b.videos_last_30d - a.videos_last_30d)[0] || null;
  return {
    ranking: ranked,
    best_overall: rows.length >= 2 && ranked[0] && num(ranked[0].score) > 0 && num(ranked[0].score) > num(ranked[1].score) ? ranked[0].id : null,
    most_active: mostActive && mostActive.videos_last_30d > 0 ? mostActive.id : null,
    declining: reports.filter(r => r.flags.some(f => f.type === "views_drop" || f.type === "engagement_drop")).map(r => ({ id: r.account.id, name: r.account.name, reasons: r.flags.filter(f => f.type === "views_drop" || f.type === "engagement_drop").map(f => f.text) })),
    scoring: { weights: wts, growth_available: hasGrowth, note: "الترتيب مركّب (تفاعل + متوسط مشاهدات الفيديو + انتظام النشر + نمو)، ولا يعتمد على عدد المشاهدات وحده." + (rows.length < 2 ? " يلزم حسابان على الأقل للترتيب." : "") }
  };
}

/** Compact, real-data-only text for the TREDO AI assistant. */
export function aiContext(overview, goals = []) {
  const lines = ["بيانات TikTok الفعلية من قاعدة بيانات TREDO (آخر مزامنة لكل حساب مذكورة). لا توجد أرقام غير هذه؛ ما هو null/غير متاح يجب ذكره كغير متاح.", "الفترة: " + overview.period];
  for (const r of overview.reports) {
    const a = r.account, t = r.totals;
    lines.push("", "الحساب: " + a.name + (a.username ? " (@" + a.username + ")" : "") + " | الحالة: " + a.status + " | آخر مزامنة: " + (a.last_synced_at || "لم تتم"));
    lines.push("المتابعون: " + (r.profile.followers ?? "غير متاح") + " | فيديوهات محللة: " + t.tracked_videos + " | مشاهدات: " + t.views + " | إعجابات: " + t.likes + " | تعليقات: " + t.comments + " | مشاركات: " + t.shares + " | تفاعل: " + (t.engagement_rate ?? "—") + "% | متوسط مشاهدات الفيديو: " + (t.avg_views ?? "—"));
    lines.push("النشر: " + r.activity.videos_per_week + " فيديو/أسبوع، آخر فيديو قبل " + (r.activity.last_post_days_ago ?? "—") + " يوم");
    const cmp = r.comparison;
    lines.push("مقارنة الفترة (جديد مقابل السابق): فيديوهات " + cmp.videos_posted.current + " مقابل " + cmp.videos_posted.previous + "، مشاهدات " + cmp.views_on_new_videos.current + " مقابل " + cmp.views_on_new_videos.previous + " (" + (cmp.views_on_new_videos.delta_pct ?? "—") + "%)، تفاعل " + (cmp.engagement_rate_new_videos.current ?? "—") + "% مقابل " + (cmp.engagement_rate_new_videos.previous ?? "—") + "%");
    if (r.growth.views !== null) lines.push("نمو المشاهدات الكلية خلال الفترة: " + r.growth.views + (r.growth.followers !== null ? " | نمو المتابعين: " + r.growth.followers : ""));
    if (r.videos.top.length) lines.push("أفضل فيديوهات: " + r.videos.top.slice(0, 3).map(v => "«" + (v.title || v.video_id).slice(0, 40) + "» " + v.views + " مشاهدة/" + v.engagement_rate + "%").join(" ؛ "));
    if (r.videos.bottom.length) lines.push("أضعف فيديوهات: " + r.videos.bottom.slice(0, 3).map(v => "«" + (v.title || v.video_id).slice(0, 40) + "» " + v.views + " مشاهدة/" + v.engagement_rate + "%").join(" ؛ "));
    const c = r.content;
    lines.push("المحتوى الأنجح: مدة " + (c.best_duration?.name || "غير كافٍ") + " | وسم " + (c.best_hashtag?.name || "غير كافٍ") + " | وقت " + (c.best_time_band?.name || "غير كافٍ") + " | يوم " + (c.best_weekday?.name || "غير كافٍ"));
    if (r.flags.length) lines.push("تنبيهات: " + r.flags.map(f => f.text).join(" | "));
  }
  const cmp = overview.comparison;
  if (cmp.ranking.length > 1) lines.push("", "ترتيب الحسابات (مركّب): " + cmp.ranking.map(r => r.rank + ") " + r.name + " " + r.score).join(" ؛ ") + " | الأكثر نشاطاً: " + (cmp.ranking.find(r => r.id === cmp.most_active)?.name || "—"));
  if (goals.length) lines.push("", "الأهداف: " + goals.map(g => (g.label || g.metric_label) + " [" + g.period + "] " + (g.current ?? "—") + "/" + g.target + " (" + (g.progress_pct ?? "—") + "%)").join(" ؛ "));
  lines.push("", "قيد: TikTok API الرسمي لا يعطي نصوص التعليقات ولا ديموغرافيا الجمهور. أي تعليقات تظهر أدناه هي مستوردة يدوياً من صاحب الحساب ويجب ذكر ذلك عند تحليلها.");
  return lines.join("\n");
}

// ---------- audience comments (manually imported; TikTok API does not provide comment text) ----------
const STOP = new Set(("في من على الى إلى عن مع هذا هذه هاي هذي هذا ذلك التي الذي كل بس بعد قبل او أو ثم لكن بل ما مو لا لم لن هو هي هم انت انتم انا نحن شو شنو ايش وين ليش شلون كم هل اكو ماكو الي اللي لي لك له لها لهم يا اي ان أن إن كان كانت يكون تكون عند عدنا عندي مال مالت the and for you your are was this that with have from what how why where when can not but its it's".split(/\s+/)));
const POS = ["حلو", "ممتاز", "رائع", "شكرا", "شكراً", "مشكور", "يعطيك", "عاش", "تسلم", "مفيد", "كفو", "احسنت", "أحسنت", "جميل", "وفقك", "بارك", "استفدت", "ما شاء الله", "ماشاء الله", "👍", "❤", "🔥", "😍", "great", "thanks", "good"];
const NEG = ["نصاب", "نصب", "احتيال", "كذب", "كذاب", "سيء", "زبالة", "خسرت", "خسارة", "غلط", "فاشل", "سرقة", "تضليل", "ما ينفع", "ما يفيد", "مو صحيح", "وهم", "😡", "👎", "🤬", "scam", "fake", "fraud"];
const QWORDS = /^(شلون|شنو|ليش|وين|منو|كم|هل|اكو|شكد|متى|ايش|إيش|كيف|لماذا|ماذا|أين|how|what|why|where|when|can|do|is|are)(?=\s|$|[؟?!.,،])/i;
export const COMMENT_LIMITS = { perImport: 500, maxChars: 600, perAccount: 2000 };

export function normalizeComment(s) { return String(s || "").normalize("NFKC").replace(/[ً-ٰٟـ]/g, "").replace(/\s+/g, " ").trim(); }
const isQuestion = t => /[؟?]/.test(t) || QWORDS.test(t);
const tokens = t => (t.toLowerCase().match(/[\p{L}\p{N}_#]{3,}/gu) || []).filter(w => !STOP.has(w) && !/^\d+$/.test(w));
const hits = (t, list) => list.some(w => t.toLowerCase().includes(w));

export function analyzeComments(rawComments) {
  const comments = rawComments.map(normalizeComment).filter(Boolean);
  const total = comments.length;
  if (!total) return { total: 0, enough_data: false, note: "لا توجد تعليقات مستوردة لهذا الحساب بعد. ألصق التعليقات (سطر لكل تعليق) أو ارفع ملف نصي.", questions: [], topics: [], sentiment: null, ideas: [], needs_attention: [] };
  const qMap = new Map(), topicMap = new Map();
  const sentiment = { positive: 0, negative: 0, neutral: 0, mixed: 0 };
  const attention = [];
  for (const c of comments) {
    if (isQuestion(c)) { const key = c.replace(/[؟?!.،,]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase(); const cur = qMap.get(key) || { text: c, count: 0 }; cur.count++; qMap.set(key, cur); }
    for (const w of new Set(tokens(c))) topicMap.set(w, (topicMap.get(w) || 0) + 1);
    const p = hits(c, POS), n = hits(c, NEG);
    sentiment[p && n ? "mixed" : p ? "positive" : n ? "negative" : "neutral"]++;
    if (n && attention.length < 10) attention.push(c.slice(0, 200));
  }
  const questions = [...qMap.values()].sort((a, b) => b.count - a.count).slice(0, 15).map(q => ({ text: q.text.slice(0, 200), count: q.count }));
  const topics = [...topicMap.entries()].filter(([, n]) => n >= 2 || total < 20).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([word, count]) => ({ word, count, pct: round(pct(count, total), 1) }));
  const sp = k => round(pct(sentiment[k], total), 1);
  const ideas = [
    ...questions.slice(0, 5).map(q => "فيديو يجاوب مباشرة: «" + q.text.slice(0, 90) + "»" + (q.count > 1 ? " (تكرر " + q.count + " مرات)" : "")),
    ...topics.slice(0, 3).map(t => "محتوى يشرح «" + t.word + "» (ذُكر في " + t.pct + "% من التعليقات)")
  ];
  if (sentiment.negative / total >= 0.15) ideas.push("فيديو يعالج الشكوك والاعتراضات المتكررة بصدق (جزء ملحوظ من التعليقات سلبي).");
  return {
    total, enough_data: total >= 30,
    note: (total < 30 ? "العينة صغيرة (أقل من 30 تعليقاً)، النتائج أولية. " : "") + "تصنيف المشاعر تقريبي بقاموس كلمات عربية/إنكليزية ولا يفهم السخرية؛ التعليقات مستوردة يدوياً ولم تأتِ من TikTok API.",
    questions, question_ratio: round(pct(questions.reduce((s, q) => s + q.count, 0), total), 1), topics,
    sentiment: { ...sentiment, positive_pct: sp("positive"), negative_pct: sp("negative"), neutral_pct: sp("neutral"), mixed_pct: sp("mixed") },
    ideas, needs_attention: attention
  };
}
