-- For a database created from the first schema.sql (before R2 packages).
-- Run once:  npx wrangler d1 execute luma-license --remote --file=migrations/0002_packages.sql
ALTER TABLE licenses ADD COLUMN email_mac TEXT;
CREATE INDEX IF NOT EXISTS licenses_email ON licenses(email_mac);

CREATE TABLE IF NOT EXISTS packages (
  object_key  TEXT PRIMARY KEY,
  plugin_id   TEXT NOT NULL,
  version     TEXT NOT NULL,
  platform    TEXT NOT NULL,
  requires    TEXT NOT NULL DEFAULT 'license',
  sha256      TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS packages_plugin ON packages(plugin_id);

CREATE TABLE IF NOT EXISTS downloads (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  object_key  TEXT NOT NULL,
  plugin_id   TEXT NOT NULL,
  version     TEXT NOT NULL,
  platform    TEXT NOT NULL,
  kind        TEXT NOT NULL,
  plan        TEXT,
  license_id  TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS downloads_plugin ON downloads(plugin_id, kind);
CREATE INDEX IF NOT EXISTS downloads_license ON downloads(license_id, created_at);
