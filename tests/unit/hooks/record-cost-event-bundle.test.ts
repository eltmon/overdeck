import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { calculateCost, getPricing } from '../../../src/lib/cost.js';
import { openDatabase } from '../../../src/lib/database/driver.js';

/**
 * PAN-5879 / PAN-5104: run the COMMITTED cost hook bundle the way `pan sync`
 * deploys it — copied to `$OVERDECK_HOME/bin/`, with no repo or node_modules
 * beside it — against a scratch overdeck.db shaped like a real one after the
 * PAN-3917 cut (init migration applied, pipeline-mirror tables such as
 * `agents` dropped by the dashboard boot step).
 *
 * The stale bundle checked for `agents`, found nothing, tried to re-run the
 * init migration from `~/.overdeck/drizzle/…` (absent), threw ENOENT, and
 * wrote only the JSONL line. It also priced Fable 5.2 as Fable 5.
 */

const REPO = new URL('../../../', import.meta.url).pathname;
const BUNDLE = join(REPO, 'sync-sources', 'hooks', 'record-cost-event.js');
const INIT_MIGRATION = join(REPO, 'drizzle', 'overdeck', '0000_overdeck_init.sql');
/** What `dropPipelineStateMirrorTables` (src/lib/overdeck/infra.ts) removes at dashboard boot. */
const DROPPED_AT_BOOT = ['review_run_agents', 'review_runs', 'agents', 'issue_policy', 'status_history', 'review_status'];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

describe('committed record-cost-event.js bundle', () => {
  it('records a Claude Code cost event in cost_events at Fable 5.2 pricing', () => {
    const home = mkdtempSync(join(tmpdir(), 'cost-hook-bundle-'));
    dirs.push(home);
    const overdeckHome = join(home, '.overdeck');
    const bin = join(overdeckHome, 'bin');
    mkdirSync(bin, { recursive: true });
    const deployed = join(bin, 'record-cost-event.js');
    copyFileSync(BUNDLE, deployed);
    const dbPath = join(overdeckHome, 'overdeck.db');
    seedDatabase(dbPath);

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

    const result = spawnSync(process.execPath, [deployed], {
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

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('SQLite write failed');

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
});
