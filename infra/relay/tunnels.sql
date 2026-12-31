CREATE TABLE IF NOT EXISTS tunnel_allocations (
  environment_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  zone_id TEXT NOT NULL,
  hostname TEXT NOT NULL UNIQUE,
  tunnel_name TEXT NOT NULL UNIQUE,
  tunnel_id TEXT UNIQUE,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
