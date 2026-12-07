/**
 * PAN-6230 FR-2 (NFR-1): move a project's memory home, `memory/<old>/`, to
 * `memory/<new>/` during `pan project rename-key`. CLI-only; the dashboard is
 * stopped, so no process holds the memory search database open.
 *
 * - `memory/<old>` absent: when `memory/<new>` exists, re-run the in-place
 *   rewrites below (resume: an earlier run may have moved the directory and
 *   failed a rewrite); every rewrite matches only the old key.
 * - `memory/<new>` absent: rename the directory, then in its memory-search.db
 *   move `memory_fts.project_id`, project-scope `reset_markers` and the
 *   absolute `observation_index` paths to the new key; rewrite `projectId` in
 *   every `<workspace>/metadata.json` and project-scope ids in reset-markers.json.
 * - `memory/<new>` present (agents key their home by checkout folder, so it
 *   often is): merge. Workspace subdirectories move with rename(2); the old
 *   database's rows are copied into the new one with the same rewrites
 *   (search rowids are reassigned; nothing stores them); reset-markers.json
 *   files are unioned; whatever is left of `memory/<old>` is renamed to
 *   `memory/.renamed-<old>-<UTC yyyymmddHHMMss>/`. Nothing is deleted.
 *
 * Observation JSONL lines keep their old `projectId` (append-only;
 * `observation_index.byte_offset` points into them). No reader picks a memory
 * home or a search row's project from a line's `projectId` (checked for
 * PAN-6230 IC-1), so the old value inside a line is inert.
 */
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { SqliteDatabase } from '../database/driver.js';
import type { RenameKeyContext, RenameKeyStep, RenameKeyStepPreflight } from '../projects/rename-key/types.js';
import { openMemoryFtsDatabaseAt } from './fts-operations.js';

const STEP = 'memory home';
const DB_FILE = 'memory-search.db';
const MARKERS_FILE = 'reset-markers.json';
/** Children of a memory home that a merge combines rather than moves. */
const MERGED_CHILDREN = new Set([DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`, MARKERS_FILE]);

const FTS_COLUMNS = [
  'content', 'display_content', 'source', 'branch', 'entry_date', 'entry_time', 'entry_type', 'files', 'tags',
  'doc_type', 'scope', 'project_id', 'workspace_id', 'issue_id', 'run_id', 'session_id', 'agent_role', 'agent_harness',
] as const;

interface ResetMarkerEntry {
  scope?: unknown;
  scopeId?: unknown;
  [key: string]: unknown;
}

function homes(ctx: RenameKeyContext): { base: string; oldHome: string; newHome: string } {
  const base = join(ctx.overdeckHome, 'memory');
  return { base, oldHome: join(base, ctx.oldKey), newHome: join(base, ctx.newKey) };
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

/** UTC `yyyymmddHHMMss`. */
function stamp(now: Date): string {
  return now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

async function writeAtomically(path: string, text: string): Promise<void> {
  const temp = `${path}.rename-key.tmp`;
  await writeFile(temp, text, 'utf-8');
  await rename(temp, path);
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}

/** Rewrite `projectId` in a workspace's metadata.json when it names the old key. */
async function rewriteWorkspaceMetadata(workspaceDir: string, ctx: RenameKeyContext): Promise<void> {
  const path = join(workspaceDir, 'metadata.json');
  const record = await readJson<Record<string, unknown> | null>(path, null);
  if (!record || record['projectId'] !== ctx.oldKey) return;
  await writeAtomically(path, `${JSON.stringify({ ...record, projectId: ctx.newKey }, null, 2)}\n`);
}

function remapMarker(marker: ResetMarkerEntry, ctx: RenameKeyContext): ResetMarkerEntry {
  return marker.scope === 'project' && marker.scopeId === ctx.oldKey ? { ...marker, scopeId: ctx.newKey } : marker;
}

async function childDirectories(dir: string): Promise<string[]> {
  return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/** The key rewrites inside one memory search database; the caller holds the transaction. */
function rewriteKeyStatements(db: SqliteDatabase, ctx: RenameKeyContext): void {
  db.prepare('UPDATE memory_fts SET project_id = ? WHERE project_id = ?').run(ctx.newKey, ctx.oldKey);
  db.prepare("UPDATE reset_markers SET scope_id = ? WHERE scope = 'project' AND scope_id = ?").run(ctx.newKey, ctx.oldKey);
  db.prepare('UPDATE observation_index SET observation_path_jsonl = replace(observation_path_jsonl, ?, ?)')
    .run(`/memory/${ctx.oldKey}/`, `/memory/${ctx.newKey}/`);
}

function rewriteKeysIn(db: SqliteDatabase, ctx: RenameKeyContext): void {
  db.transaction(() => rewriteKeyStatements(db, ctx))();
}

function closeCheckpointed(db: SqliteDatabase): void {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

/**
 * The in-place rewrites of `memory/<new>`: its search database, workspace
 * metadata.json and reset-markers.json. Every rewrite matches only the old
 * key, so it is safe to run again; a resumed run uses it to finish a home
 * whose directory moved before a rewrite failed.
 */
async function rewriteHomeInPlace(ctx: RenameKeyContext): Promise<void> {
  const { newHome } = homes(ctx);
  const dbPath = join(newHome, DB_FILE);
  if (existsSync(dbPath)) {
    const db = openMemoryFtsDatabaseAt(dbPath);
    try {
      rewriteKeysIn(db, ctx);
    } finally {
      closeCheckpointed(db);
    }
  }
  for (const workspace of await childDirectories(newHome)) await rewriteWorkspaceMetadata(join(newHome, workspace), ctx);
  const markersPath = join(newHome, MARKERS_FILE);
  if (existsSync(markersPath)) {
    const markers = await readJson<ResetMarkerEntry[]>(markersPath, []);
    const remapped = markers.map((marker) => remapMarker(marker, ctx));
    if (remapped.some((marker, index) => marker !== markers[index])) {
      await writeAtomically(markersPath, `${JSON.stringify(remapped, null, 2)}\n`);
    }
  }
}

/** Copy the old database's rows into the new one, then set the old file aside so a re-run skips it. */
function mergeDatabases(oldDbPath: string, newDbPath: string, ctx: RenameKeyContext): void {
  // Bring the old file's schema up to date (the branch column) and fold its WAL in.
  closeCheckpointed(openMemoryFtsDatabaseAt(oldDbPath));
  const db = openMemoryFtsDatabaseAt(newDbPath);
  try {
    db.prepare('ATTACH DATABASE ? AS renamed_old').run(oldDbPath);
    try {
      const columns = FTS_COLUMNS.join(', ');
      const projected = FTS_COLUMNS.map((column) => (column === 'project_id' ? 'CASE WHEN project_id = ? THEN ? ELSE project_id END' : column)).join(', ');
      db.transaction(() => {
        db.prepare(`INSERT INTO memory_fts (${columns}) SELECT ${projected} FROM renamed_old.memory_fts`).run(ctx.oldKey, ctx.newKey);
        db.prepare(`INSERT INTO reset_markers (scope, scope_id, from_timestamp, reason, created_at)
          SELECT scope, CASE WHEN scope = 'project' AND scope_id = ? THEN ? ELSE scope_id END, from_timestamp, reason, created_at
          FROM renamed_old.reset_markers`).run(ctx.oldKey, ctx.newKey);
        db.prepare(`INSERT OR REPLACE INTO observation_index (id, observation_path_jsonl, byte_offset)
          SELECT id, replace(observation_path_jsonl, ?, ?), byte_offset FROM renamed_old.observation_index`)
          .run(`/memory/${ctx.oldKey}/`, `/memory/${ctx.newKey}/`);
        rewriteKeyStatements(db, ctx);
      })();
    } finally {
      db.exec('DETACH DATABASE renamed_old');
    }
  } finally {
    closeCheckpointed(db);
  }
}

async function mergeHomes(ctx: RenameKeyContext, now: Date): Promise<void> {
  const { base, oldHome, newHome } = homes(ctx);
  for (const workspace of await childDirectories(oldHome)) {
    await rename(join(oldHome, workspace), join(newHome, workspace));
    await rewriteWorkspaceMetadata(join(newHome, workspace), ctx);
  }
  const oldMarkersPath = join(oldHome, MARKERS_FILE);
  if (existsSync(oldMarkersPath)) {
    const newMarkersPath = join(newHome, MARKERS_FILE);
    const merged = (await readJson<ResetMarkerEntry[]>(newMarkersPath, [])).map((marker) => remapMarker(marker, ctx));
    const seen = new Set(merged.map((marker) => JSON.stringify(marker)));
    for (const marker of (await readJson<ResetMarkerEntry[]>(oldMarkersPath, [])).map((entry) => remapMarker(entry, ctx))) {
      if (!seen.has(JSON.stringify(marker))) merged.push(marker);
    }
    await writeAtomically(newMarkersPath, `${JSON.stringify(merged, null, 2)}\n`);
  }
  const oldDbPath = join(oldHome, DB_FILE);
  if (existsSync(oldDbPath)) {
    const newDbPath = join(newHome, DB_FILE);
    if (existsSync(newDbPath)) {
      mergeDatabases(oldDbPath, newDbPath, ctx);
      await rename(oldDbPath, `${oldDbPath}.merged`);
    } else {
      closeCheckpointed(openMemoryFtsDatabaseAt(oldDbPath));
      await rename(oldDbPath, newDbPath);
      const db = openMemoryFtsDatabaseAt(newDbPath);
      try {
        rewriteKeysIn(db, ctx);
      } finally {
        closeCheckpointed(db);
      }
    }
  }
  await rename(oldHome, join(base, `.renamed-${ctx.oldKey}-${stamp(now)}`));
}

async function plainRename(ctx: RenameKeyContext): Promise<void> {
  const { oldHome, newHome } = homes(ctx);
  await rename(oldHome, newHome);
  await rewriteHomeInPlace(ctx);
}

export function memoryRenameStep(now: () => Date = () => new Date()): RenameKeyStep {
  return {
    name: STEP,
    async preflight(ctx): Promise<RenameKeyStepPreflight> {
      const { oldHome, newHome } = homes(ctx);
      if (!isDirectory(oldHome)) return { step: STEP, count: 0, detail: 'no memory home' };
      const children = await readdir(oldHome);
      if (!isDirectory(newHome)) return { step: STEP, count: children.length, detail: 'rename' };
      const existing = new Set(await readdir(newHome));
      const clashes = children.filter((name) => !MERGED_CHILDREN.has(name) && existing.has(name));
      return clashes.length > 0
        ? { step: STEP, count: children.length, detail: 'merge', refusal: `both memory homes contain ${clashes.map((name) => `"${name}"`).join(', ')}` }
        : { step: STEP, count: children.length, detail: 'merge' };
    },
    async apply(ctx) {
      const { oldHome, newHome } = homes(ctx);
      if (isDirectory(oldHome)) {
        if (!isDirectory(newHome)) await plainRename(ctx);
        else await mergeHomes(ctx, now());
      } else if (isDirectory(newHome)) {
        // Resume: an earlier run may have moved the directory and then failed a rewrite.
        await rewriteHomeInPlace(ctx);
      }
    },
  };
}
