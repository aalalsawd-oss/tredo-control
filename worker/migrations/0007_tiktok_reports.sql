-- TREDO Control: automatic TikTok reports (daily/weekly/monthly) with an approval inbox.
-- Additive only. One report per owner/period/period_key (idempotent generation).
CREATE TABLE IF NOT EXISTS tiktok_reports (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  period TEXT NOT NULL CHECK(period IN ('daily','weekly','monthly')),
  period_key TEXT NOT NULL,
  generated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  headline_json TEXT NOT NULL DEFAULT '{}',
  summary_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  decided_at TEXT,
  decision_note TEXT NOT NULL DEFAULT '',
  UNIQUE(owner_email, period, period_key)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_reports_owner
  ON tiktok_reports(owner_email, status, generated_at DESC);
