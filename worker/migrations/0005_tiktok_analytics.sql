-- TREDO Control: TikTok analytics (daily snapshots + per-account goals)
-- Apply after 0004_tiktok_oauth.sql. Additive only (CREATE IF NOT EXISTS), no existing table is altered.
-- Everything stored here comes from the official TikTok Display API (public metrics) or is typed by the admin.

-- One row per account per day (latest sync of the day wins). Used for growth and period comparison.
CREATE TABLE IF NOT EXISTS tiktok_account_snapshots (
  account_id TEXT NOT NULL,
  captured_day TEXT NOT NULL,            -- YYYY-MM-DD (UTC)
  captured_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  follower_count INTEGER,                -- NULL unless user.info.stats is granted
  following_count INTEGER,
  likes_count INTEGER,
  video_count INTEGER,
  total_views INTEGER NOT NULL DEFAULT 0, -- sum over the videos we could read
  total_likes INTEGER NOT NULL DEFAULT 0,
  total_comments INTEGER NOT NULL DEFAULT 0,
  total_shares INTEGER NOT NULL DEFAULT 0,
  videos_tracked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, captured_day)
);

-- Per-video metric history (one row per video per day).
CREATE TABLE IF NOT EXISTS tiktok_video_snapshots (
  account_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  captured_day TEXT NOT NULL,
  view_count INTEGER,
  like_count INTEGER,
  comment_count INTEGER,
  share_count INTEGER,
  PRIMARY KEY (account_id, video_id, captured_day)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_video_snapshots_day
  ON tiktok_video_snapshots(account_id, captured_day);

-- Goals per account. metric: followers | views | likes | comments | shares | engagement_rate | videos | manual
-- period: weekly | monthly. For count metrics the target is the INCREASE wanted during the period.
-- `manual` goals (e.g. Telegram joins, page visits) have no TikTok data source, so current_value is typed by the admin.
CREATE TABLE IF NOT EXISTS tiktok_goals (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  account_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  period TEXT NOT NULL DEFAULT 'weekly' CHECK(period IN ('weekly','monthly')),
  target REAL NOT NULL,
  current_value REAL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_tiktok_goals_owner
  ON tiktok_goals(owner_email, active);
