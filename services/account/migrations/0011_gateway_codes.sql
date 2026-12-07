-- PAN-6242: single-use codes for the mcp.overdeck.ai gateway sign-in, and the 'mcp-gateway' sign-in purpose.
-- A row lives at most 5 minutes and holds the account's email for that time only. code_hash is the SHA-256 of the code.
-- SQLite cannot alter a CHECK constraint, so auth_requests is rebuilt (rows live 10 minutes, copied anyway).
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
CREATE TABLE gateway_codes (
  code_hash      TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  github_login   TEXT NOT NULL,
  email          TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX gateway_codes_user ON gateway_codes (user_id);

CREATE TABLE auth_requests_new (
  state_hash TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL CHECK (purpose IN ('pkce', 'device', 'admin', 'account', 'mcp-gateway')),
  payload    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT INTO auth_requests_new SELECT state_hash, purpose, payload, created_at, expires_at FROM auth_requests;
DROP TABLE auth_requests;
ALTER TABLE auth_requests_new RENAME TO auth_requests;
