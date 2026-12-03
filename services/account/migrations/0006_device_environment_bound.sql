-- A device either holds its environment (environment_bound = 1, reported to the directory) or not (0).
-- At most one active device per (user, environment) holds it. Existing rows keep holding theirs.
-- The new unique index is created before the old one is dropped, so a unique index always exists.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
ALTER TABLE devices ADD COLUMN environment_bound INTEGER NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX devices_user_env_bound_active ON devices (user_id, environment_id) WHERE revoked_at IS NULL AND environment_bound = 1;
DROP INDEX devices_user_env_active;
CREATE INDEX devices_user_env_active ON devices (user_id, environment_id) WHERE revoked_at IS NULL;
