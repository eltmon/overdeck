-- PAN-6957: single-use codes for the connect.overdeck.ai owner check, and the 'connect-install' sign-in purpose.
-- A row lives at most 5 minutes. code_hash is the SHA-256 of the code. client_state is the install link's state.
-- SQLite cannot alter a CHECK constraint, so auth_requests is rebuilt (rows live 10 minutes, copied anyway).
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
CREATE TABLE connect_codes (
  code_hash      TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  github_login   TEXT NOT NULL,
  client_state   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX connect_codes_user ON connect_codes (user_id);

CREATE TABLE auth_requests_new (
  state_hash TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL CHECK (purpose IN ('pkce', 'device', 'admin', 'account', 'mcp-gateway', 'connect-install')),
  payload    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT INTO auth_requests_new SELECT state_hash, purpose, payload, created_at, expires_at FROM auth_requests;
DROP TABLE auth_requests;
ALTER TABLE auth_requests_new RENAME TO auth_requests;
