/**
 * Spawns the Claude Code cost hook (sync-sources/hooks/record-cost-event.ts)
 * against a fixture transcript under a throwaway HOME and checks the archive
 * line it appends (PAN-6056).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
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
  home = mkdtempSync(join(tmpdir(), 'overdeck-cost-hook-'));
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

function runHook(transcriptPath: string, env: NodeJS.ProcessEnv, cwd = home): Promise<number | null> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, HOOK], {
      cwd,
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

describe('record-cost-event hook and a second run at the same time (PAN-8130)', () => {
  const lockDir = () => join(home, '.overdeck', 'costs', 'state', 's1.lock.d');

  it('waits for the first run, and the archive holds each request once', async () => {
    const transcript = writeTranscript('claude-opus-5-5', 'req-0');
    const line = readFileSync(transcript, 'utf-8');
    writeFileSync(transcript, Array.from({ length: 40 }, (_, index) => line.replace('req-0', `req-${index}`)).join(''));

    await Promise.all([runHook(transcript, hookEnv({})), runHook(transcript, hookEnv({}))]);

    expect(archiveLines().map((event) => event.requestId)).toEqual(Array.from({ length: 40 }, (_, index) => `req-${index}`));
    expect(existsSync(lockDir())).toBe(false);
  }, 60_000);

  it('records nothing while another run holds the lock for longer than its wait, and catches up later', async () => {
    const transcript = writeTranscript('claude-opus-5-5', 'req-1');
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), 'pid'), String(process.pid));
    await runHook(transcript, hookEnv({ OVERDECK_COST_LOCK_WAIT_SECONDS: '0' }));
    expect(archiveLines()).toEqual([]);

    rmSync(lockDir(), { recursive: true });
    await runHook(transcript, hookEnv({ OVERDECK_COST_LOCK_WAIT_SECONDS: '0' }));
    expect(archiveLines()).toHaveLength(1);
  }, 60_000);
});

describe('record-cost-event hook and the issue of a session (PAN-8130)', () => {
  it('takes it from the folder when neither the environment nor a branch names one', async () => {
    const workspace = join(home, 'feature-pan-77');
    mkdirSync(workspace);
    await runHook(writeTranscript('claude-opus-5-5', 'req-1'), { ...hookEnv({ OVERDECK_ISSUE_ID: '' }), GIT_CEILING_DIRECTORIES: home }, workspace);
    expect(archiveLines()).toMatchObject([{ issueId: 'PAN-77' }]);
  }, 60_000);
});

describe('record-cost-event hook and advisor calls (PAN-7459)', () => {
  const ADVISED = 'req_011CiJNn9kQK6mdZNonQxiGV';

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

describe('record-cost-event hook that reads a session from its beginning (PAN-7828)', () => {
  /** One line of a reply; a reply of a model of another provider has several, and no request id. */
  const line = (id: string, timestamp: string | undefined, over: Record<string, unknown> = {}) => `${JSON.stringify({
    type: 'assistant', requestId: id, ...(timestamp ? { timestamp } : {}), ...over,
    message: { id: `msg-${id}`, model: over.model ?? 'claude-opus-5-6', usage: { input_tokens: 100, output_tokens: 50 } },
  })}\n`;
  const write = (...lines: string[]) => {
    const path = join(home, 'transcript.jsonl');
    writeFileSync(path, lines.join(''));
    return path;
  };
  const DAYS = ['2026-12-20T10:00:00.000Z', '2026-12-22T10:00:00.000Z', '2026-12-27T10:00:00.000Z'] as const;

  it('stores each request with its own time in both stores, and not with the time of the reading', async () => {
    const dbPath = initOverdeckDb();
    await runHook(write(...DAYS.map((day, index) => line(`r${index}`, day))), hookEnv({}));
    expect(archiveLines().map((event) => event.ts)).toEqual(DAYS);
    expect(query(dbPath, 'SELECT ts FROM cost_events ORDER BY id').map((row) => new Date(row.ts as number).toISOString())).toEqual(DAYS);
  }, 60_000);

  it('gives a request without a time that of the line before it, else that of the start of the transcript', async () => {
    const path = write(line('r0', undefined), `${JSON.stringify({ type: 'user', timestamp: DAYS[0] })}\n`, line('r1', undefined), line('r2', DAYS[2]));
    const nextHour = Date.now() / 1000 + 3600;
    utimesSync(path, nextHour, nextHour);
    await runHook(path, hookEnv({}));
    expect(archiveLines().map((event) => event.ts)).toEqual([statSync(path).birthtime.toISOString(), DAYS[0], DAYS[2]]);
  }, 60_000);

  it('counts nothing twice that is stored already, also a reply without a request id', async () => {
    const dbPath = initOverdeckDb();
    const other = { requestId: undefined, model: 'k3' };
    const lines = [line('r0', DAYS[0]), line('r1', DAYS[1], other), line('r1', DAYS[1].replace('00.000', '01.000'), other), line('r2', DAYS[2], other)];
    // As `pan cost backfill` stores the last one: no id, and the time of its line.
    const db = openDatabase(dbPath);
    db.prepare("INSERT INTO cost_events (ts, session_id, model, cost) VALUES (?, 's1', 'k3', 1)").run(Date.parse(DAYS[2]));
    db.close();
    for (const _run of [1, 2]) {
      await runHook(write(...lines), hookEnv({}));
      rmSync(join(home, '.overdeck', 'costs', 'state'), { recursive: true });
    }
    expect(archiveLines().map((event) => event.requestId)).toEqual(['r0', 'msg-r1']);
    expect(archiveLines()[1]).toHaveProperty('contextTokens', 100);
    expect(query(dbPath, 'SELECT request_id FROM cost_events ORDER BY id').map((row) => row.request_id)).toEqual([null, 'r0', 'msg-r1']);
  }, 60_000);

  it('adds no line when another writer stores the request between its look and its write', async () => {
    const dbPath = initOverdeckDb();
    const db = openDatabase(dbPath);
    // The other writer: its row is there at the moment at which the recorder inserts its own.
    db.exec("CREATE TRIGGER other BEFORE INSERT ON cost_events WHEN NEW.session_id = 's1' BEGIN INSERT INTO cost_events (ts, request_id) VALUES (1, NEW.request_id); END");
    db.close();
    await runHook(write(line('r0', DAYS[0])), hookEnv({}));
    expect(archiveLines()).toEqual([]);
    expect(query(dbPath, 'SELECT ts, request_id FROM cost_events')).toEqual([{ ts: 1, request_id: 'r0' }]);
  }, 60_000);
});
