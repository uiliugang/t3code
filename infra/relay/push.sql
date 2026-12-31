CREATE TABLE IF NOT EXISTS android_devices (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  push_token TEXT UNIQUE,
  bundle_id TEXT,
  device_json TEXT NOT NULL,
  PRIMARY KEY (user_id, device_id)
);
