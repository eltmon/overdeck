import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildHookBundles } from '../../../scripts/check-hook-bundles.mjs';

import { calculateCost, getPricing } from '../../../src/lib/cost.js';
import { openDatabase } from '../../../src/lib/database/driver.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';
import { openOverdeckDatabaseForInsert } from '../../../src/lib/overdeck/insert-only-db.js';

/**
 * PAN-5879 / PAN-5104: run the BUILT cost hook bundle the way pan sync
 * deploys it (PAN-6079: built here into a temp dir, never read from a commit) — copied to `$OVERDECK_HOME/bin/`, with no repo or node_modules
 * beside it — against a scratch overdeck.db shaped like a real one after the
 * PAN-3917 cut (init migration applied, pipeline-mirror tables such as
 * `agents` dropped by the dashboard boot step).
 *
 * The stale bundle checked for `agents`, found nothing, tried to re-run the
 * init migration from `~/.overdeck/drizzle/…` (absent), threw ENOENT, and
 * wrote only the JSONL line. It also priced Fable 5.2 as Fable 5.
 *
 * The hook runs synchronously on every tool call, so it must take the shared
 * write lock only for its own INSERT: no migration, schema top-ups or
 * `… WHERE x IS NULL` backfills (the shared door runs all three on open).
 */

const REPO = new URL('../../../', import.meta.url).pathname;
let buildDir = '';
let BUNDLE = '';

beforeAll(() => {
  buildDir = mkdtempSync(join(tmpdir(), 'cost-hook-build-'));
  const build = buildHookBundles(buildDir);
  if (!build.ok) throw new Error(`tsdown failed:\n${build.output}`);
  BUNDLE = join(buildDir, 'record-cost-event.js');
}, 120_000);

afterAll(() => {
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});
const INIT_MIGRATION = join(REPO, 'drizzle', 'overdeck', '0000_overdeck_init.sql');
/** What `dropPipelineStateMirrorTables` (src/lib/overdeck/infra.ts) removes at dashboard boot. */
const DROPPED_AT_BOOT = ['review_run_agents', 'review_runs', 'agents', 'issue_policy', 'status_history', 'review_status'];

const dirs: string[] = [];
afterEach(() => {
  closeOverdeckDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchHome(): { home: string; overdeckHome: string; dbPath: string; deployed: string } {
  const home = mkdtempSync(join(tmpdir(), 'cost-hook-bundle-'));
  dirs.push(home);
  const overdeckHome = join(home, '.overdeck');
  const bin = join(overdeckHome, 'bin');
  mkdirSync(bin, { recursive: true });
  const deployed = join(bin, 'record-cost-event.js');
  copyFileSync(BUNDLE, deployed);
  return { home, overdeckHome, dbPath: join(overdeckHome, 'overdeck.db'), deployed };
}

function runHook(home: string, overdeckHome: string, deployed: string, transcript: string) {
  return spawnSync(process.execPath, [deployed], {
    input: JSON.stringify({ session_id: 'sess-5879', transcript_path: transcript }),
    encoding: 'utf8',
    cwd: home,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      OVERDECK_HOME: overdeckHome,
      OVERDECK_AGENT_ID: 'agent-pan-5879',
      OVERDECK_ISSUE_ID: 'PAN-5879',
      OVERDECK_SESSION_TYPE: 'implementation',
    },
  });
}

/** A conversation the shared door's `started_by IS NULL` backfill would rewrite on open. */
function insertBackfillTarget(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    db.prepare('INSERT INTO conversations (id, name, cwd, created_at) VALUES (?, ?, ?, ?)').run('c1', 'scratch', '/', 1);
  } finally {
    db.close();
  }
}

function readStartedBy(dbPath: string): unknown {
  const db = openDatabase(dbPath, { readOnly: true });
  try {
    return (db.prepare("SELECT started_by FROM conversations WHERE id = 'c1'").get() as { started_by: unknown }).started_by;
  } finally {
    db.close();
  }
}

function schemaSnapshot(dbPath: string): unknown[] {
  const db = openDatabase(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();
  } finally {
    db.close();
  }
}

function seedDatabase(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    for (const statement of readFileSync(INIT_MIGRATION, 'utf8').split('--> statement-breakpoint')) {
      if (statement.trim()) db.exec(statement);
    }
    for (const table of DROPPED_AT_BOOT) db.exec(`DROP TABLE IF EXISTS \`${table}\``);
  } finally {
    db.close();
  }
}

function assistant(requestId: string, model: string, input: number, output: number): string {
  return JSON.stringify({
    type: 'assistant',
    requestId,
    message: { model, usage: { input_tokens: input, output_tokens: output } },
  });
}

// Each case spawns Node on a ~58k-line bundle or opens the shared door; under a loaded host that exceeds the 5 s default.
describe('built record-cost-event.js bundle', { timeout: 30_000 }, () => {
  it('records a Claude Code cost event in cost_events at Fable 5.2 pricing', () => {
    const { home, overdeckHome, dbPath, deployed } = scratchHome();
    seedDatabase(dbPath);
    insertBackfillTarget(dbPath);
    const schemaBefore = schemaSnapshot(dbPath);

    const transcript = join(home, 'transcript.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'user', message: { content: 'hi' } }),
        assistant('req-1', 'claude-fable-5-2', 1000, 1000),
        // Claude Code writes several transcript entries per API request; one event per requestId.
        assistant('req-1', 'claude-fable-5-2', 1000, 1000),
      ].join('\n') + '\n',
    );

    const result = runHook(home, overdeckHome, deployed, transcript);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    // Only the INSERT wrote: no schema top-up, no backfill.
    expect(schemaSnapshot(dbPath)).toEqual(schemaBefore);
    expect(readStartedBy(dbPath)).toBeNull();

    const db = openDatabase(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare('SELECT agent_id, issue_id, session_id, provider, model, input, output, cost FROM cost_events')
        .all() as Array<Record<string, unknown>>;
      const fable52 = getPricing('anthropic', 'claude-fable-5-2');
      const fable5 = getPricing('anthropic', 'claude-fable-5');
      expect(fable52?.model).toBe('claude-fable-5-2');
      const expected = calculateCost({ inputTokens: 1000, outputTokens: 1000, cacheTTL: '5m' }, fable52!);
      expect(expected).not.toBe(calculateCost({ inputTokens: 1000, outputTokens: 1000, cacheTTL: '5m' }, fable5!));
      expect(rows).toEqual([
        {
          agent_id: 'agent-pan-5879',
          issue_id: 'PAN-5879',
          session_id: 'sess-5879',
          provider: 'anthropic',
          model: 'claude-fable-5-2',
          input: 1000,
          output: 1000,
          cost: expected,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it('stores the row in a database that does not have the PAN-7459 columns yet', () => {
    const { home, overdeckHome, dbPath, deployed } = scratchHome();
    seedDatabase(dbPath);
    const old = openDatabase(dbPath);
    for (const column of ['cache_write_1h', 'context_tokens']) old.exec(`ALTER TABLE cost_events DROP COLUMN ${column}`);
    old.close();
    const transcript = join(home, 'transcript.jsonl');
    writeFileSync(transcript, assistant('req-1', 'claude-opus-5-6', 10, 20) + '\n');

    const result = runHook(home, overdeckHome, deployed, transcript);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    const db = openDatabase(dbPath, { readOnly: true });
    try {
      expect(db.prepare('SELECT request_id, input, output, account_key FROM cost_events').all()).toEqual([
        { request_id: 'req-1', input: 10, output: 20, account_key: 'claude:native' },
      ]);
    } finally {
      db.close();
    }
  });

  it('never creates overdeck.db and keeps the JSONL line when the database does not exist', () => {
    const { home, overdeckHome, dbPath, deployed } = scratchHome();
    const transcript = join(home, 'transcript.jsonl');
    writeFileSync(transcript, assistant('req-1', 'claude-opus-5-5', 10, 20) + '\n');

    const result = runHook(home, overdeckHome, deployed, transcript);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(existsSync(dbPath)).toBe(false);
    const jsonl = readFileSync(join(overdeckHome, 'costs', 'events.jsonl'), 'utf8').trim().split('\n');
    expect(jsonl).toHaveLength(1);
    expect(JSON.parse(jsonl[0]!)).toMatchObject({ requestId: 'req-1', model: 'claude-opus-5-5', issueId: 'PAN-5879' });
  });
});

describe('openOverdeckDatabaseForInsert', { timeout: 30_000 }, () => {
  /** PRAGMA data_version on an observer connection changes only when another connection commits. */
  function commitsBy(dbPath: string, open: () => void): boolean {
    const observer = openDatabase(dbPath, { readOnly: true });
    try {
      const version = () => (observer.prepare('PRAGMA data_version').get() as { data_version: number }).data_version;
      const before = version();
      open();
      return version() !== before;
    } finally {
      observer.close();
    }
  }

  it('opens without writing, where the shared door backfills on open', () => {
    const { dbPath } = scratchHome();
    seedDatabase(dbPath);
    insertBackfillTarget(dbPath);

    expect(commitsBy(dbPath, () => openOverdeckDatabaseForInsert(dbPath)?.close())).toBe(false);
    expect(readStartedBy(dbPath)).toBeNull();

    // Control: the probe does see a write, and the door makes one on this database.
    expect(commitsBy(dbPath, () => getOverdeckDatabase(dbPath))).toBe(true);
    closeOverdeckDatabase();
    expect(readStartedBy(dbPath)).not.toBeNull();
  });

  it('returns null without creating the file when the database does not exist', () => {
    const { dbPath } = scratchHome();
    expect(openOverdeckDatabaseForInsert(dbPath)).toBeNull();
    expect(existsSync(dbPath)).toBe(false);
  });
});
