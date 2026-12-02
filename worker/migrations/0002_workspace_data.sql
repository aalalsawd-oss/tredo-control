-- TREDO Control: central workspace data
-- Apply once to the existing tredo-control-data D1 database.

CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT '',
  product TEXT NOT NULL DEFAULT 'غير محدد',
  question TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'جديد',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_leads_owner_created ON leads(owner_email, created_at DESC);

CREATE TABLE IF NOT EXISTS metrics (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  week TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  comments INTEGER NOT NULL DEFAULT 0,
  shares INTEGER NOT NULL DEFAULT 0,
  followers INTEGER NOT NULL DEFAULT 0,
  telegram_joins INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(owner_email, week)
);
CREATE INDEX IF NOT EXISTS idx_metrics_owner_week ON metrics(owner_email, week DESC);

CREATE TABLE IF NOT EXISTS workspace_settings (
  owner_email TEXT NOT NULL,
  setting_key TEXT NOT NULL,
  value_text TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(owner_email, setting_key)
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task TEXT NOT NULL DEFAULT '',
  output TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_owner_created ON agent_runs(owner_email, created_at DESC);

CREATE TABLE IF NOT EXISTS upload_records (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'جديد',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_upload_records_owner_created ON upload_records(owner_email, created_at DESC);
