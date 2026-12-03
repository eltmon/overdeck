-- PAN-5800: a device-code request may ask the person to pick the machine after GitHub (pick_machine = 1).
-- The picked machine is stored as target_environment_id and target_label and returned with the token.
-- pick_token_hash is the SHA-256 of the one-time token in the picker form.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
ALTER TABLE device_grants ADD COLUMN pick_machine INTEGER NOT NULL DEFAULT 0;
ALTER TABLE device_grants ADD COLUMN target_environment_id TEXT;
ALTER TABLE device_grants ADD COLUMN target_label TEXT;
ALTER TABLE device_grants ADD COLUMN pick_token_hash TEXT;
