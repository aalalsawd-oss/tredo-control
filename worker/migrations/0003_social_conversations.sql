-- TREDO Control: read-only social conversation ingestion foundation
-- Apply after 0002_workspace_data.sql. No outbound messaging is implemented here.

CREATE TABLE IF NOT EXISTS social_connections (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('tiktok','instagram','telegram')),
  external_account_id TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  connection_status TEXT NOT NULL DEFAULT 'pending',
  scopes_json TEXT NOT NULL DEFAULT '[]',
  last_synced_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(owner_email, platform, external_account_id)
);
CREATE INDEX IF NOT EXISTS idx_social_connections_owner_platform
  ON social_connections(owner_email, platform);

CREATE TABLE IF NOT EXISTS conversation_messages (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('tiktok','instagram','telegram')),
  connection_id TEXT,
  external_conversation_id TEXT NOT NULL,
  external_message_id TEXT NOT NULL,
  participant_id TEXT NOT NULL DEFAULT '',
  participant_username TEXT NOT NULL DEFAULT '',
  participant_name TEXT NOT NULL DEFAULT '',
  message_text TEXT NOT NULL DEFAULT '',
  message_at TEXT,
  source_url TEXT NOT NULL DEFAULT '',
  analysis_status TEXT NOT NULL DEFAULT 'pending',
  lead_id TEXT,
  raw_metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(owner_email, platform, external_message_id)
);
CREATE INDEX IF NOT EXISTS idx_conversation_owner_date
  ON conversation_messages(owner_email, message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversation_participant
  ON conversation_messages(owner_email, platform, participant_id);
CREATE INDEX IF NOT EXISTS idx_conversation_analysis
  ON conversation_messages(owner_email, analysis_status, created_at);

CREATE TABLE IF NOT EXISTS lead_sources (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  connection_id TEXT,
  external_conversation_id TEXT NOT NULL DEFAULT '',
  external_participant_id TEXT NOT NULL DEFAULT '',
  first_message_id TEXT NOT NULL DEFAULT '',
  last_message_at TEXT,
  evidence_summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(owner_email, lead_id, platform, external_participant_id)
);
CREATE INDEX IF NOT EXISTS idx_lead_sources_owner_lead
  ON lead_sources(owner_email, lead_id);
