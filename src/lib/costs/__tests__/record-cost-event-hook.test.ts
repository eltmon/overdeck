/**
 * Spawns the Claude Code cost hook (sync-sources/hooks/record-cost-event.ts)
 * against a fixture transcript under a throwaway HOME and checks the archive
 * line it appends (PAN-6056).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../database/driver.js';

const REPO_ROOT = resolve(__dirname, '../../../..');
const HOOK = join(REPO_ROOT, 'sync-sources/hooks/record-cost-event.ts');
// The hook runs with cwd in the temp home, so load tsx by absolute URL.
const TSX_LOADER = pathToFileURL(join(REPO_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6056-cost-hook-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function writeTranscript(model: string, requestId: string, extra: Record<string, unknown> = {}): string {
  const path = join(home, 'transcript.jsonl');
  const entry = {
    type: 'assistant',
    requestId,
    ...extra,
    message: {
      model,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
    },
  };
  writeFileSync(path, JSON.stringify(entry) + '\n', 'utf-8');
  return path;
}

/** Inherited env minus every ANTHROPIC_* and OVERDECK_* variable, pointed at the temp home. */
function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('ANTHROPIC_') || name.startsWith('OVERDECK_')) continue;
    env[name] = value;
  }
  return {
    ...env,
    HOME: home,
    OVERDECK_HOME: join(home, '.overdeck'),
    OVERDECK_AGENT_ID: 'agent-test-1',
    OVERDECK_ISSUE_ID: 'ZZTEST-1',
    ...extra,
  };
}

function runHook(transcriptPath: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, HOOK], {
      cwd: home,
      env,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`hook exited ${code}: ${stderr}`));
      else resolvePromise(code);
    });
    child.stdin.end(JSON.stringify({ session_id: 's1', transcript_path: transcriptPath }));
  });
}

function archiveLines(): Array<Record<string, unknown>> {
  const file = join(home, '.overdeck', 'costs', 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('record-cost-event hook accountKey (PAN-6056)', () => {
  it('stamps codex:pool for a gpt model routed through CLIProxy', async () => {
    const transcript = writeTranscript('gpt-5.5', 'req-gpt');
    await runHook(transcript, hookEnv({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' }));
    const lines = archiveLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ model: 'gpt-5.5', provider: 'openai', accountKey: 'codex:pool' });
  }, 60_000);

  it('stamps claude:native for a claude model with no ANTHROPIC_* env', async () => {
    const transcript = writeTranscript('claude-sonnet-4-6', 'req-claude');
    await runHook(transcript, hookEnv({}));
    const lines = archiveLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ model: 'claude-sonnet-4-6', provider: 'anthropic', accountKey: 'claude:native' });
  }, 60_000);

  it('records an unpriced model at cost 0 instead of skipping it', async () => {
    const transcript = writeTranscript('claude-future-9', 'req-unpriced');
    await runHook(transcript, hookEnv({}));
    const lines = archiveLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ model: 'claude-future-9', cost: 0, input: 100, output: 50 });
  }, 60_000);
});

describe('record-cost-event hook effort (PAN-6079)', () => {
  it('records the effort written on the assistant record', async () => {
    const transcript = writeTranscript('claude-opus-5-5', 'req-high', { effort: 'high' });
    await runHook(transcript, hookEnv({}));
    const lines = archiveLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ requestId: 'req-high', effort: 'high' });
  }, 60_000);

  it('falls back to perTurnEffort when the record has no effort', async () => {
    const transcript = writeTranscript('claude-opus-5-5', 'req-low', { perTurnEffort: 'low' });
    await runHook(transcript, hookEnv({}));
    const lines = archiveLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ requestId: 'req-low', effort: 'low' });
  }, 60_000);

  it('writes no effort key when the record carries no level', async () => {
    const transcript = writeTranscript('claude-opus-5-5', 'req-none');
    await runHook(transcript, hookEnv({}));
    const lines = archiveLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toHaveProperty('effort');
  }, 60_000);
});

describe('record-cost-event hook and a transcript that is being written (PAN-7178)', () => {
  it('leaves a half-written last line for the next run and records it once it is complete', async () => {
    const transcript = writeTranscript('claude-opus-5-5', 'req-1');
    const first = readFileSync(transcript, 'utf-8');
    // A character of several bytes before the cut: the offset counts bytes.
    const second = `${JSON.stringify({ ...JSON.parse(first), requestId: 'req-2', note: '✓é' })}\n`;
    const offset = () => Number(readFileSync(join(home, '.overdeck', 'costs', 'state', 's1.offset'), 'utf-8'));
    const recorded = () => archiveLines().map((line) => line.requestId);

    writeFileSync(transcript, first + second.slice(0, -20));
    await runHook(transcript, hookEnv({}));
    expect(recorded()).toEqual(['req-1']);
    expect(offset()).toBe(Buffer.byteLength(first));

    // Nothing complete is new: the offset stays.
    await runHook(transcript, hookEnv({}));
    expect(offset()).toBe(Buffer.byteLength(first));

    writeFileSync(transcript, first + second);
    await runHook(transcript, hookEnv({}));
    expect(recorded()).toEqual(['req-1', 'req-2']);
    expect(offset()).toBe(Buffer.byteLength(first + second));
  }, 60_000);
});

describe('record-cost-event hook and advisor calls (PAN-7459)', () => {
  const ADVISED = 'req_011CiJNn9kQK6mdZNonQxiGV';

  function initOverdeckDb(): string {
    const dbPath = join(home, '.overdeck', 'overdeck.db');
    mkdirSync(join(home, '.overdeck'), { recursive: true });
    const db = openDatabase(dbPath);
    try {
      for (const statement of readFileSync(join(REPO_ROOT, 'drizzle/overdeck/0000_overdeck_init.sql'), 'utf8').split('--> statement-breakpoint')) {
        if (statement.trim()) db.exec(statement);
      }
    } finally {
      db.close();
    }
    return dbPath;
  }

  function query(dbPath: string, sql: string): Array<Record<string, unknown>> {
    const db = openDatabase(dbPath, { readOnly: true });
    try {
      return db.prepare(sql).all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  }

  function writeAdvisedRequest(): string {
    const lines = readFileSync(join(__dirname, 'fixtures/claude/advisor-session.jsonl'), 'utf-8').split('\n');
    const path = join(home, 'transcript.jsonl');
    writeFileSync(path, `${lines.filter((line) => line.includes(ADVISED)).join('\n')}\n`);
    return path;
  }

  it('records one request and one advisor event in both stores, also when it runs twice from the start', async () => {
    const dbPath = initOverdeckDb();
    const transcript = writeAdvisedRequest();
    await runHook(transcript, hookEnv({ OVERDECK_SESSION_TYPE: 'work' }));
    // A lost offset and seen list: cost_events alone must stop the second run.
    rmSync(join(home, '.overdeck', 'costs', 'state'), { recursive: true, force: true });
    await runHook(transcript, hookEnv({ OVERDECK_SESSION_TYPE: 'work' }));

    expect(archiveLines()).toMatchObject([
      { requestId: ADVISED, sessionType: 'work', model: 'claude-opus-5-6', input: 4, output: 609, cacheRead: 292912, cacheWrite: 3543, cacheWrite1h: 2952, contextTokens: 148525 },
      { requestId: `${ADVISED}#advisor-1`, sessionType: 'advisor', model: 'claude-fable-5-2', input: 148425, output: 5993, cost: 1.42712, cacheWrite1h: 0, accountKey: 'claude:native', issueId: 'ZZTEST-1' },
    ]);
    expect(archiveLines()[1]).not.toHaveProperty('contextTokens');
    expect(query(dbPath, 'SELECT request_id, session_type, model, input + output + cache_read + cache_write AS tokens, cache_write_1h, context_tokens FROM cost_events ORDER BY id')).toEqual([
      { request_id: ADVISED, session_type: 'work', model: 'claude-opus-5-6', tokens: 297068, cache_write_1h: 2952, context_tokens: 148525 },
      { request_id: `${ADVISED}#advisor-1`, session_type: 'advisor', model: 'claude-fable-5-2', tokens: 154418, cache_write_1h: 0, context_tokens: null },
    ]);
  }, 60_000);

  it('appends no line for a request that cost_events already holds', async () => {
    const dbPath = initOverdeckDb();
    const db = openDatabase(dbPath);
    db.prepare('INSERT INTO cost_events (ts, request_id) VALUES (?, ?)').run(Date.now(), 'req-known');
    db.close();
    await runHook(writeTranscript('claude-opus-5-6', 'req-known'), hookEnv({}));
    expect(archiveLines()).toEqual([]);
    expect(query(dbPath, 'SELECT request_id FROM cost_events')).toEqual([{ request_id: 'req-known' }]);
  }, 60_000);
});
