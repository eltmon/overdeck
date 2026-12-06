-- PAN-5490: MCP relay hostnames (PRD PAN-5058 D-2, D-3). One active row per device. A released row is kept so its label is never allocated again.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.
CREATE TABLE mcp_hostnames (
  label       TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  device_id   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  released_at INTEGER
);
CREATE UNIQUE INDEX mcp_hostnames_active_device ON mcp_hostnames (device_id) WHERE released_at IS NULL;
CREATE INDEX mcp_hostnames_user ON mcp_hostnames (user_id);
