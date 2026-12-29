/**
 * Spawns the Claude Code cost hook (sync-sources/hooks/record-cost-event.ts)
 * against a fixture session with subagent transcripts under a throwaway HOME
 * and checks the archive lines the subagent pass appends (PAN-6221).
 */
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../../database/driver.js';
import { SUBAGENT_TAIL_MAX_BYTES } from '../claude-subagent-tail.js';

const REPO_ROOT = resolve(__dirname, '../../../..');
const HOOK = join(REPO_ROOT, 'sync-sources/hooks/record-cost-event.ts');
// The hook runs with cwd in the temp home, so load tsx by absolute URL.
const TSX_LOADER = pathToFileURL(join(REPO_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;
const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

let home: string;
let projectDir: string;
let mainTranscript: string;
let sessionDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6221-cost-hook-'));
  projectDir = join(home, '.claude', 'projects', '-proj');
  sessionDir = join(projectDir, SESSION);
  mkdirSync(join(sessionDir, 'subagents'), { recursive: true });
  mainTranscript = join(projectDir, `${SESSION}.jsonl`);
  writeFileSync(mainTranscript, `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function pricedLine(ids: { requestId?: string; messageId: string }): string {
  return `${JSON.stringify({
    type: 'assistant',
    ...(ids.requestId ? { requestId: ids.requestId } : {}),
    timestamp: '2026-12-06T12:00:00.000Z',
    message: {
      id: ids.messageId,
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
    },
  })}\n`;
}

/** agent-x.jsonl with one requestId line and one message.id-only line. */
function writeAgentX(): string {
  const path = join(sessionDir, 'subagents', 'agent-x.jsonl');
  writeFileSync(
    path,
    pricedLine({ requestId: 'req-sub-1', messageId: 'msg-sub-1' }) + pricedLine({ messageId: 'msg-sub-2' }),
  );
  return path;
}

/** Inherited env minus every ANTHROPIC_* and OVERDECK_* variable, pointed at the temp home. */
function hookEnv(): NodeJS.ProcessEnv {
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
  };
}

function runHook(event: Record<string, unknown> = { session_id: SESSION, transcript_path: mainTranscript }): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, HOOK], {
      cwd: home,
      env: hookEnv(),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`hook exited ${code}: ${stderr}`));
      else resolvePromise();
    });
    child.stdin.end(JSON.stringify(event));
  });
}

function eventsFile(): string {
  return join(home, '.overdeck', 'costs', 'events.jsonl');
}

function archiveLines(): Array<Record<string, unknown>> {
  if (!existsSync(eventsFile())) return [];
  return readFileSync(eventsFile(), 'utf-8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function offsetMapPath(): string {
  return join(home, '.overdeck', 'costs', 'state', `${SESSION}.subagents.json`);
}

function initOverdeckDb(): string {
  const dbPath = join(home, '.overdeck', 'overdeck.db');
  mkdirSync(join(home, '.overdeck'), { recursive: true });
  const db = openDatabase(dbPath);
  try {
    const migration = readFileSync(join(REPO_ROOT, 'drizzle', 'overdeck', '0000_overdeck_init.sql'), 'utf8');
    for (const statement of migration.split('--> statement-breakpoint')) {
      const trimmed = statement.trim();
      if (trimmed) db.exec(trimmed);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

describe('record-cost-event hook subagent pass (PAN-6221)', () => {
  it('records subagent lines with the parent session id and env attribution, once', async () => {
    writeAgentX();

    await runHook();
    const lines = archiveLines();
    expect(lines.map((line) => line.requestId)).toEqual(['req-sub-1', 'msg-sub-2']);
    for (const line of lines) {
      expect(line).toMatchObject({
        sessionId: SESSION,
        agentId: 'agent-test-1',
        issueId: 'ZZTEST-1',
        accountKey: 'claude:native',
        ts: '2026-12-06T12:00:00.000Z',
      });
      expect(line).not.toHaveProperty('warnings');
    }

    await runHook();
    expect(archiveLines()).toHaveLength(2);
  }, 30_000);

  it('records a new subagent line when the main transcript has no new bytes', async () => {
    const agentX = writeAgentX();
    await runHook();
    const mainOffset = readFileSync(join(home, '.overdeck', 'costs', 'state', `${SESSION}.offset`), 'utf-8');
    expect(Number(mainOffset)).toBe(statSync(mainTranscript).size);

    appendFileSync(agentX, pricedLine({ requestId: 'req-sub-3', messageId: 'msg-sub-3' }));
    await runHook();

    expect(archiveLines().map((line) => line.requestId)).toEqual(['req-sub-1', 'msg-sub-2', 'req-sub-3']);
  }, 30_000);

  it('skips a key already in cost_events and writes the database row before the archive line', async () => {
    const dbPath = initOverdeckDb();
    const seed = openDatabase(dbPath);
    seed.prepare('INSERT INTO cost_events (ts, request_id) VALUES (?, ?)').run(Date.now(), 'req-sub-1');
    seed.close();
    writeAgentX();

    await runHook();

    expect(archiveLines().map((line) => line.requestId)).toEqual(['msg-sub-2']);
    const db = openDatabase(dbPath);
    try {
      const row = db.prepare('SELECT session_id, agent_id FROM cost_events WHERE request_id = ?').get('msg-sub-2');
      expect(row).toEqual({ session_id: SESSION, agent_id: 'agent-test-1' });
    } finally {
      db.close();
    }
  }, 30_000);

  it('keeps the offset when the archive cannot be written and records both lines on the next run', async () => {
    writeAgentX();
    mkdirSync(eventsFile(), { recursive: true });

    await runHook();

    const stored = existsSync(offsetMapPath())
      ? (JSON.parse(readFileSync(offsetMapPath(), 'utf-8')) as { files: Record<string, { offset: number }> })
      : { files: {} };
    expect(stored.files['subagents/agent-x.jsonl']?.offset ?? 0).toBe(0);

    rmSync(eventsFile(), { recursive: true, force: true });
    await runHook();

    expect(archiveLines().map((line) => line.requestId)).toEqual(['req-sub-1', 'msg-sub-2']);
  }, 30_000);

  it('drains the SubagentStop transcript in one run even past the normal budget', async () => {
    const padding = `${JSON.stringify({ type: 'user', message: { content: 'p'.repeat(64 * 1024) } })}\n`;
    const padLines = Math.ceil((SUBAGENT_TAIL_MAX_BYTES + 1024 * 1024) / padding.length);

    // A changed transcript that sorts before the named one and alone exceeds the normal budget.
    writeFileSync(join(sessionDir, 'subagents', 'agent-a.jsonl'), padding.repeat(padLines));

    const runDir = join(sessionDir, 'subagents', 'workflows', 'wf_1');
    mkdirSync(runDir, { recursive: true });
    const agentY = join(runDir, 'agent-y.jsonl');
    writeFileSync(
      agentY,
      pricedLine({ requestId: 'req-y-1', messageId: 'msg-y-1' })
        + padding.repeat(padLines)
        + pricedLine({ requestId: 'req-y-2', messageId: 'msg-y-2' })
        + pricedLine({ requestId: 'req-y-3', messageId: 'msg-y-3' }),
    );
    expect(statSync(agentY).size).toBeGreaterThan(SUBAGENT_TAIL_MAX_BYTES);

    await runHook({
      hook_event_name: 'SubagentStop',
      session_id: SESSION,
      transcript_path: mainTranscript,
      agent_transcript_path: agentY,
    });

    expect(archiveLines().map((line) => line.requestId)).toEqual(['req-y-1', 'req-y-2', 'req-y-3']);
  }, 60_000);

  it('records an advisor call of a subagent once, without a context size (PAN-7459)', async () => {
    const dbPath = initOverdeckDb();
    const request = 'req_011CiJNn9kQK6mdZNonQxiGV';
    const lines = readFileSync(join(__dirname, 'fixtures/claude/advisor-session.jsonl'), 'utf-8').split('\n');
    writeFileSync(join(sessionDir, 'subagents', 'agent-adv.jsonl'), `${lines.filter((line) => line.includes(request)).join('\n')}\n`);

    await runHook();
    rmSync(join(home, '.overdeck', 'costs', 'state'), { recursive: true, force: true });
    await runHook();

    expect(archiveLines()).toMatchObject([
      { requestId: request, sessionType: 'implementation', input: 4, output: 609, cacheWrite1h: 2952 },
      { requestId: `${request}#advisor-1`, sessionType: 'advisor', model: 'claude-fable-5-2', input: 148425, sessionId: SESSION },
    ]);
    const db = openDatabase(dbPath, { readOnly: true });
    try {
      expect(db.prepare('SELECT request_id, session_type, context_tokens FROM cost_events ORDER BY id').all()).toEqual([
        { request_id: request, session_type: 'implementation', context_tokens: null },
        { request_id: `${request}#advisor-1`, session_type: 'advisor', context_tokens: null },
      ]);
    } finally {
      db.close();
    }
  }, 60_000);

  it('stores a reply whose first line is not final once, and the correction adds the rest once (PAN-7918)', async () => {
    const counts = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    const replyLine = (output: number, advisor: object[]) => `${JSON.stringify({
      type: 'assistant', requestId: 'req-late', timestamp: '2026-12-06T12:00:00.000Z',
      message: {
        id: 'msg-late', model: 'claude-sonnet-4-6',
        usage: { ...counts(100, output), iterations: [{ type: 'message', ...counts(100, output) }, ...advisor] },
      },
    })}\n`;
    const transcript = join(sessionDir, 'subagents', 'agent-late.jsonl');
    writeFileSync(transcript, replyLine(2, []) + replyLine(900, [{ type: 'advisor_message', model: 'claude-fable-5-2', ...counts(5000, 400) }]));
    const twoHoursAgo = Date.now() / 1000 - 7200; // the correction leaves younger transcripts to the hook
    utimesSync(transcript, twoHoursAgo, twoHoursAgo);

    const env = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
    Object.assign(process.env, { HOME: home, OVERDECK_HOME: join(home, '.overdeck') });
    vi.resetModules();
    const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../overdeck/infra.js');
    try {
      const rows = () => getOverdeckDatabase().prepare('SELECT request_id, output FROM cost_events ORDER BY id').all();
      const recorded = [{ request_id: 'req-late', output: 2 }, { request_id: 'req-late#advisor-1', output: 400 }];
      getOverdeckDatabase(); // creates the database the hook writes to
      await runHook();
      expect(rows()).toEqual(recorded);

      const { correctClaudeCosts } = await import('../claude-cost-correction.js');
      expect(await correctClaudeCosts({ maxMs: 60_000 })).toMatchObject({ lateUsage: 1, advisorCalls: 0, errors: [] });
      expect(rows()).toEqual([...recorded, { request_id: 'req-late#late', output: 898 }]);
      expect(archiveLines().map((event) => event.requestId)).toEqual(['req-late', 'req-late#advisor-1', 'req-late#late']);
    } finally {
      closeOverdeckDatabase();
      for (const [name, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 60_000);
});
