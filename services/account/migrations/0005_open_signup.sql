-- PAN-5455: open sign-up. grants.granted_via gains 'open-signup' and blocked_accounts is new.
-- SQLite cannot alter a CHECK constraint, so grants is rebuilt with every row copied.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.

CREATE TABLE grants_new (
  github_id         INTEGER PRIMARY KEY,
  github_login      TEXT NOT NULL,
  entitlement       TEXT NOT NULL DEFAULT 'tester',
  storage_cap_bytes INTEGER,
  note              TEXT,
  granted_at        INTEGER NOT NULL,
  expires_at        INTEGER,
  granted_via       TEXT NOT NULL CHECK (granted_via IN ('admin-add', 'admin-allow-pending', 'open-signup'))
);
INSERT INTO grants_new SELECT github_id, github_login, entitlement, storage_cap_bytes, note, granted_at, expires_at, granted_via FROM grants;
DROP TABLE grants;
ALTER TABLE grants_new RENAME TO grants;

CREATE TABLE blocked_accounts (
  github_id    INTEGER PRIMARY KEY,
  github_login TEXT NOT NULL,
  blocked_at   INTEGER NOT NULL
);
