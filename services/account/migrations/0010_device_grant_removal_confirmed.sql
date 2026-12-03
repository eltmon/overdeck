-- PAN-5888: the recent-removal step of a device-code grant.
-- step_token_hash is the SHA-256 of the one-time token in the step form (separate from pick_token_hash).
-- removal_confirmed_at is when the person confirmed the step (epoch ms). Token exchange refuses to bind an
-- environment whose device was removed after this time, or at all when it is NULL.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
ALTER TABLE device_grants ADD COLUMN step_token_hash TEXT;
ALTER TABLE device_grants ADD COLUMN removal_confirmed_at INTEGER;
