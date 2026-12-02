-- TREDO Control: manually imported audience comments (TikTok API does not expose comment text).
-- Additive only. Text is whatever the admin pastes/uploads; it is stored per account and never sent anywhere except the TREDO assistant when asked.
CREATE TABLE IF NOT EXISTS tiktok_imported_comments (
  account_id TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  video_ref TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id, text_hash)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_imported_comments_acc
  ON tiktok_imported_comments(account_id, created_at DESC);
