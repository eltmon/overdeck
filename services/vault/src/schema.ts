/**
 * The tables of one vault's Durable Object (PAN-4297). They hold ids, sizes, times and encrypted bytes
 * only. The prefix is there because docs/legal/EVIDENCE.md lists the tables of all services by name.
 */
export const VAULT_SCHEMA = [
  // One row, made at the first write. The byte counts are kept here so that no request adds up a table.
  `CREATE TABLE IF NOT EXISTS vault_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    vault_id TEXT NOT NULL,
    ref_bytes INTEGER NOT NULL DEFAULT 0,
    object_bytes INTEGER NOT NULL DEFAULT 0
  )`,
  // `seq` is the row id, so a pull reads one range. A write gives its ref a new one.
  `CREATE TABLE IF NOT EXISTS vault_refs (
    seq INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    version TEXT NOT NULL,
    value BLOB NOT NULL
  )`,
  // One row per op of an uncommitted batch, and one with the name '' that describes the batch: its number
  // of parts and ops, its bytes and the time of its first part.
  `CREATE TABLE IF NOT EXISTS vault_ref_parts (
    id INTEGER PRIMARY KEY,
    batch_id TEXT NOT NULL,
    name TEXT NOT NULL,
    expected TEXT,
    version TEXT,
    value BLOB,
    parts INTEGER,
    ops INTEGER,
    bytes INTEGER,
    created_at INTEGER,
    UNIQUE (batch_id, name)
  )`,
  `CREATE INDEX IF NOT EXISTS vault_ref_batches ON vault_ref_parts (batch_id) WHERE name = ''`,
  `CREATE TABLE IF NOT EXISTS vault_slots (
    name TEXT PRIMARY KEY,
    value BLOB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vault_objects (
    object_id TEXT PRIMARY KEY,
    upload_id TEXT NOT NULL,
    size INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vault_uploads (
    upload_id TEXT PRIMARY KEY,
    object_id TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vault_machines (
    holder TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    since INTEGER NOT NULL
  )`,
];
