-- PAN-7699: when the connect directory confirmed that it deleted the records of a revoked device. NULL until then.
ALTER TABLE devices ADD COLUMN directory_forgotten_at INTEGER;
