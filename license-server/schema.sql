-- LUMA license server (Cloudflare D1 / SQLite).
--
-- What is stored, and how:
--   *_mac  HMAC-SHA256 with the server secret HASH_PEPPER. One-way: used to
--          look a value up (license key, device, order, claim, IP) without
--          keeping the value itself.
--   *_enc  AES-256-GCM with the server secret DATA_KEY ("k1.<iv>.<ct>").
--          Readable only by the Worker, for support (email, device name).
--   Plain  only what statistics need: plan, status, source, timestamps.
-- A leaked database therefore holds no license key, e-mail, device name
-- or IP address in readable form.

CREATE TABLE IF NOT EXISTS licenses (
  id              TEXT PRIMARY KEY,
  key_mac         TEXT NOT NULL UNIQUE,
  key_hint        TEXT NOT NULL,                -- last 4 characters, shown to the owner
  plan            TEXT NOT NULL,                -- 'test' | 'pro'
  status          TEXT NOT NULL DEFAULT 'active', -- 'active' | 'revoked'
  max_devices     INTEGER NOT NULL DEFAULT 2,
  source          TEXT NOT NULL,                -- 'test' | 'purchase'
  order_mac       TEXT UNIQUE,
  order_enc       TEXT,
  email_enc       TEXT,
  claim_mac       TEXT UNIQUE,                  -- in-app purchase hand-off
  key_enc         TEXT,                         -- only until claimed, then cleared
  claimed_at      INTEGER,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activations (
  id              TEXT PRIMARY KEY,
  license_id      TEXT NOT NULL REFERENCES licenses(id),
  device_mac      TEXT NOT NULL,
  device_enc      TEXT NOT NULL,                -- {"name","platform","appVersion"}
  created_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  deactivated_at  INTEGER
);
CREATE INDEX IF NOT EXISTS activations_license ON activations(license_id, deactivated_at);

-- Abuse limits. The subject is an HMAC of the IP; rows older than an hour
-- are deleted on every check.
CREATE TABLE IF NOT EXISTS rate_events (
  bucket      TEXT NOT NULL,
  subject_mac TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_events_lookup ON rate_events(bucket, subject_mac, created_at);
