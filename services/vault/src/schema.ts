/**
 * The tables of one vault's Durable Object (PAN-4297). They hold ids, sizes, times and encrypted bytes
 * only. The prefix is there because docs/legal/EVIDENCE.md lists the tables of all services by name.
 */
export const VAULT_SCHEMA = [
  // One row, made at the first request. The counts are kept here so that no request adds up a table.
  // `refs` leaves out the notes that a key rotation leaves (refs.ts).
  // `vault_id` is null until the first write. The budget columns are a BudgetState (request-budget.ts).
  // `closing` is set while the vault is being deleted ('account' or 'lapse'), `emptied_at` when an
  // account's vault is gone, and `check_at` is the next lapse check of a vault above the free cap.
  `CREATE TABLE IF NOT EXISTS vault_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    user_id TEXT NOT NULL,
    vault_id TEXT,
    refs INTEGER NOT NULL DEFAULT 0,
    ref_bytes INTEGER NOT NULL DEFAULT 0,
    objects INTEGER NOT NULL DEFAULT 0,
    object_bytes INTEGER NOT NULL DEFAULT 0,
    reserved_bytes INTEGER NOT NULL DEFAULT 0,
    budget_spent REAL NOT NULL DEFAULT 0,
    budget_at INTEGER NOT NULL DEFAULT 0,
    budget_base INTEGER NOT NULL DEFAULT 0,
    closing TEXT,
    emptied_at INTEGER,
    check_at INTEGER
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
  // The R2 key of an object is `<user_id>/<object_id>/<upload_id>`. WITHOUT ROWID writes one row, not two.
  `CREATE TABLE IF NOT EXISTS vault_objects (
    object_id TEXT PRIMARY KEY,
    upload_id TEXT NOT NULL,
    size INTEGER NOT NULL
  ) WITHOUT ROWID`,
  // Uploads that have reserved `bytes` and not committed.
  `CREATE TABLE IF NOT EXISTS vault_uploads (
    upload_id TEXT PRIMARY KEY,
    object_id TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  // The machines that write. `device_id` is the machine's newest device, whose removal frees the place.
  `CREATE TABLE IF NOT EXISTS vault_machines (
    holder TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    since INTEGER NOT NULL
  ) WITHOUT ROWID`,
];
