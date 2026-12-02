-- TREDO Control: official TikTok Login Kit (OAuth v2) accounts
-- Apply after 0003_social_conversations.sql. Additive only (CREATE IF NOT EXISTS).
-- Access/refresh tokens are stored ENCRYPTED (AES-GCM, key = Worker secret TIKTOK_TOKEN_ENC_KEY).
-- No passwords are ever stored. Tokens are never returned by any API route.

CREATE TABLE IF NOT EXISTS tiktok_accounts (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  open_id TEXT NOT NULL,
  union_id TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'connected' CHECK(status IN ('connected','disconnected','expired','error')),
  follower_count INTEGER,
  following_count INTEGER,
  likes_count INTEGER,
  video_count INTEGER,
  access_token_enc TEXT,
  refresh_token_enc TEXT,
  access_expires_at TEXT,
  refresh_expires_at TEXT,
  last_synced_at TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  disconnected_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(owner_email, open_id)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_accounts_owner
  ON tiktok_accounts(owner_email, status);

-- One-time invite links: the admin creates one per account owner (or for a reconnect).
CREATE TABLE IF NOT EXISTS tiktok_invites (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  reconnect_account_id TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_tiktok_invites_owner
  ON tiktok_invites(owner_email, created_at DESC);

-- Short-lived, single-use OAuth `state` values (stored hashed).
CREATE TABLE IF NOT EXISTS tiktok_oauth_states (
  state_hash TEXT PRIMARY KEY,
  invite_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Latest Display API videos per account (public metrics only).
CREATE TABLE IF NOT EXISTS tiktok_videos (
  account_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  cover_image_url TEXT NOT NULL DEFAULT '',
  share_url TEXT NOT NULL DEFAULT '',
  duration INTEGER,
  view_count INTEGER,
  like_count INTEGER,
  comment_count INTEGER,
  share_count INTEGER,
  created_time INTEGER,
  fetched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id, video_id)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_videos_account
  ON tiktok_videos(account_id, created_time DESC);
