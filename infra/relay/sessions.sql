CREATE TABLE IF NOT EXISTS personal_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS personal_sessions_expiry ON personal_sessions (expires);
