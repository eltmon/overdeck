-- PAN-5888: when the person confirmed the recent-removal step for a device-code grant (epoch ms).
-- Token exchange refuses to bind an environment whose device was removed after this time, or at all when it is NULL.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
ALTER TABLE device_grants ADD COLUMN removal_confirmed_at INTEGER;
