CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  client_scope TEXT,
  car TEXT NOT NULL,
  visit_window TEXT NOT NULL,
  purpose TEXT NOT NULL,
  intent_hint TEXT NOT NULL,
  injection INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('queued','processing','completed','failed','rejected')),
  category TEXT,
  summary TEXT,
  next_step TEXT,
  provider TEXT CHECK(provider IN ('yandex','rules'))
);
CREATE INDEX IF NOT EXISTS leads_by_time ON leads(created_at DESC);
CREATE INDEX IF NOT EXISTS leads_client_time ON leads(client_scope, created_at);
