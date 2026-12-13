-- LUMA Manager 0.2.1: record agreement to the terms and privacy policy.
-- Run once: npx wrangler d1 execute luma-license --remote --file=migrations/0003_consents.sql
CREATE TABLE IF NOT EXISTS consents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  license_id TEXT NOT NULL,
  activation_id TEXT,
  legal_version TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS consents_license ON consents (license_id);
