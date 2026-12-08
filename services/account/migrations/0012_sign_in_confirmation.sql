-- PAN-6231: a consent step for a local sign-in. After the GitHub leg resolves the identity, a local client
-- (a loopback port, or the native app scheme) does not mint at once: the pending sign-in is held here and an
-- Authorize page is shown, and the authorization code is issued only after the person confirms on this origin.
-- The hosted share page (a fixed https origin) is exempt and keeps minting at once.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
CREATE TABLE sign_in_confirmations (
  confirm_token_hash TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL,
  redirect_uri       TEXT NOT NULL,
  client_state       TEXT NOT NULL,
  code_challenge     TEXT NOT NULL,
  platform           TEXT NOT NULL,
  environment_id     TEXT NOT NULL,
  request_place      TEXT,
  created_at         INTEGER NOT NULL,
  expires_at         INTEGER NOT NULL
);
