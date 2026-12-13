export const statements = [
  `CREATE TABLE IF NOT EXISTS camera_displays (
    id TEXT PRIMARY KEY,
    pair_code TEXT UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    account_id TEXT,
    site_id TEXT,
    camera_id TEXT,
    sleep_minutes INTEGER NOT NULL DEFAULT 2
  )`,
];
