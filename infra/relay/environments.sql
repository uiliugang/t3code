CREATE TABLE IF NOT EXISTS environment_links (
  environment_id TEXT PRIMARY KEY,
  linked_at TEXT NOT NULL,
  label TEXT NOT NULL,
  public_key TEXT NOT NULL,
  credential_hash TEXT,
  endpoint TEXT NOT NULL,
  tunnel_id TEXT,
  tunnel_origin TEXT,
  notifications_enabled INTEGER NOT NULL,
  live_activities_enabled INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS environment_nonces (
  namespace TEXT NOT NULL,
  jti TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (namespace, jti)
);
CREATE INDEX IF NOT EXISTS environment_nonce_expiry ON environment_nonces (expires);

CREATE TABLE IF NOT EXISTS environment_locks (
  environment_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires INTEGER NOT NULL
);
