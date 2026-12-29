/**
 * PAN-7830: sessions that Overdeck registered while the packages had no recorder get their figures from the transcripts.
 * DbLive resolves the database path at module load, so each test sets HOME and OVERDECK_HOME before a dynamic import.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CostEvent } from '../events.js';

const REPO = resolve(import.meta.dirname, '../../../..');
const FIXTURE = join(import.meta.dirname, 'fixtures/claude/advisor-session.jsonl');
/** Seven requests and one advisor call, in USD. */
const FIXTURE_USD = 2.806103;
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const original = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7830-makeup-'));
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  vi.resetModules();
});

afterEach(async () => {
  (await import('../../overdeck/infra.js')).closeOverdeckDatabase();
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const transcriptPath = (file: string) => join(home, '.claude', 'projects', '-home-u-proj-workspaces-feature-pan-7001', file);
const at = (path: string, ageMs: number) => { utimesSync(path, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000); return path; };

/** The fixture as the transcript of session `n`, with request ids of its own. */
function transcript(n: number, { ageMs = 2 * HOUR, file = `${id(n)}.jsonl`, ids = `s${n}_` } = {}): string {
  write(transcriptPath(file), readFileSync(FIXTURE, 'utf8').replaceAll('"req_', `"${ids}req_`).replaceAll('"msg_', `"${ids}msg_`));
  return at(transcriptPath(file), ageMs);
}
const registered = (agent: string, n: number, time: string) => {
  write(join(home, '.overdeck/agents', agent, 'state.json'), JSON.stringify({ issueId: 'PAN-7001', role: 'work' }));
  write(join(home, '.overdeck/agents', agent, 'sessions.json'), `${JSON.stringify({ sessionId: id(n), at: time, source: 'launch' })}\n`);
};

async function load() {
  const { makeUpClaudeCosts, costsMadeUpSince } = await import('../claude-cost-makeup.js');
  const { getOverdeckDatabase } = await import('../../overdeck/infra.js');
  const { createUsageLedger } = await import('../../../dashboard/server/services/usage-ledger.js');
  const db = getOverdeckDatabase();
  const archivePath = join(home, '.overdeck', 'costs', 'events.jsonl');
  const archive = () => (existsSync(archivePath) ? readFileSync(archivePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as CostEvent) : []);
  const rows = () => db.prepare('SELECT * FROM cost_events ORDER BY id').all() as Array<Record<string, string | number | null>>;
  /** Requests and USD of each of the three places where costs are counted. */
  const counted = async () => {
    const usage = createUsageLedger({ file: archivePath, retainDays: 100_000 });
    await usage.catchUp();
    const usd = (values: number[]) => Number(values.reduce((sum, value) => sum + value, 0).toFixed(3));
    return {
      archive: [archive().length, usd(archive().map((event) => event.cost))],
      rows: [rows().length, usd(rows().map((row) => Number(row.cost)))],
      ledger: [usage.rows(0).reduce((sum, row) => sum + row.count, 0), usd(usage.rows(0).map((row) => row.cost))],
    };
  };
  const conversation = (n: number, time: string, harness = 'claude-code') => {
    db.prepare("INSERT OR IGNORE INTO conversations (id, name, cwd, status, created_at) VALUES (?, ?, '/tmp', 'active', 1)").run(`c${n}`, `conv-${n}`);
    db.prepare('INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, ?, ?, ?)').run(`c${n}`, harness, id(n), Date.parse(time));
  };
  const run = (over: { maxMs?: number; now?: () => number } = {}) => makeUpClaudeCosts({ maxMs: 60_000, now: () => NOW, ...over });
  const sessions = () => [...new Set(rows().map((row) => row.session_id))].sort();
  return { db, run, archive, rows, counted, conversation, sessions, costsMadeUpSince };
}
const times = (n: number) => { const all = [8 * n, Number((FIXTURE_USD * n).toFixed(3))]; return { archive: all, rows: all, ledger: all }; };

describe('which sessions get their costs afterwards', () => {
  it('takes those that an agent or a conversation registered since 0.97.0 and that have no figure', async () => {
    const { db, run, conversation, sessions } = await load();
    registered('agent-pan-7001', 1, '2026-12-19T08:00:00.000Z');
    conversation(2, '2026-12-20T08:00:00Z');
    registered('agent-pan-7002', 3, '2026-12-18T23:00:00.000Z'); // before the day of 0.97.0
    conversation(4, '2026-12-20T08:00:00Z'); // has a row
    db.prepare('INSERT INTO cost_events (ts, session_id, cost, session_type) VALUES (1, ?, 1, ?)').run(id(4), 'work');
    db.prepare('INSERT INTO cost_events (ts, session_id, cost, session_type) VALUES (1, ?, 1, ?)').run(id(2), 'memory-extraction');
    conversation(6, '2026-12-28T13:00:00Z'); // registered after the first run
    for (const n of [1, 2, 3, 4, 5, 6]) transcript(n); // Overdeck does not know 5
    transcript(1, { file: `${id(1)}/subagents/agent-a.jsonl`, ids: 'sub_' });
    expect(await run()).toMatchObject({ done: true, sessions: 2, requests: 24, errors: [] });
    expect(sessions()).toEqual([id(1), id(2), id(4)]);
  });

  it('keeps a session that is at work for a later run', async () => {
    const { run, conversation, counted, costsMadeUpSince } = await load();
    conversation(1, '2026-12-20T08:00:00Z');
    transcript(1, { ageMs: HOUR / 2 });
    expect(await run()).toMatchObject({ done: false, waiting: 1, sessions: 0 });
    expect(costsMadeUpSince()).toBeNull();
    expect(await run({ now: () => NOW + HOUR })).toMatchObject({ done: true, waiting: 0, sessions: 1 });
    expect(await counted()).toEqual(times(1));
  });
});

describe('adding the costs', () => {
  it('stores each request with issue, agent, its own time and price, and never again', async () => {
    const { db, run, rows, counted, costsMadeUpSince } = await load();
    registered('agent-pan-7001', 1, '2026-12-23T08:00:00.000Z');
    transcript(1);
    const result = await run();
    expect(result).toMatchObject({ done: true, sessions: 1, requests: 8, errors: [] });
    expect(result.addedUsd).toBeCloseTo(FIXTURE_USD, 5);
    expect(await counted()).toEqual(times(1));
    expect(costsMadeUpSince()).toBe('2026-12-23T08:51:15.364Z');
    expect(rows()[0]).toMatchObject({ issue_id: 'PAN-7001', agent_id: 'agent-pan-7001', session_id: id(1), session_type: 'work', ts: Date.parse('2026-12-23T08:51:15.364Z') });

    expect(await run()).toMatchObject({ done: true, sessions: 0, requests: 0 });
    db.exec("DELETE FROM app_settings; DELETE FROM cost_reconcile_file_state; DELETE FROM cost_events");
    expect(await run()).toMatchObject({ done: true, requests: 8 }); // the rows are back, and the archive has no second line
    expect(await counted()).toEqual(times(1));
  });

  it('counts a reply without a request id once, although it has several lines', async () => {
    const { run, rows, conversation } = await load();
    conversation(1, '2026-12-20T08:00:00Z');
    const line = (message: string | undefined) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-20T09:00:00Z', message: { id: message, model: 'claude-opus-5-6', usage: { input_tokens: 5, output_tokens: 5 } } });
    write(transcriptPath(`${id(1)}.jsonl`), `${line('msg_a')}\n${line('msg_a')}\n${line('msg_b')}\n${line(undefined)}\n`);
    at(transcriptPath(`${id(1)}.jsonl`), 2 * HOUR);
    const result = await run();
    expect(result).toMatchObject({ done: true, requests: 2 });
    expect(result.errors).toEqual([{ path: transcriptPath(`${id(1)}.jsonl`), error: '1 request(s) have no id and were left out' }]);
    expect(rows().map((row) => row.request_id)).toEqual(['msg_a', 'msg_b']);
  });

  it('leaves nothing for the correction, which reads the same transcripts afterwards', async () => {
    const { run, conversation, counted } = await load();
    const { correctClaudeCosts } = await import('../claude-cost-correction.js');
    conversation(1, '2026-12-20T08:00:00Z');
    const line = (message: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-20T09:00:00Z', message: { id: message, model: 'claude-opus-5-6', usage: { input_tokens: 5, output_tokens: 5 } } });
    const main = transcript(1);
    const subagent = transcript(1, { file: `${id(1)}/subagents/agent-a.jsonl`, ids: 'sub_' });
    for (const [path, message] of [[main, 'msg_main'], [subagent, 'msg_sub']] as const) {
      // Two lines of one reply without a request id, as other providers write them.
      write(path, `${readFileSync(path, 'utf8').trimEnd()}\n${line(message)}\n${line(message)}\n`);
      at(path, 2 * HOUR);
    }
    expect(await run()).toMatchObject({ done: true, requests: 18, errors: [] });
    const before = await counted();
    expect(await correctClaudeCosts({ maxMs: 60_000, now: () => NOW })).toMatchObject({ filesRead: 2, missingRequests: 0, advisorCalls: 0, errors: [] });
    expect(await counted()).toEqual(before);
  });

  it('goes on with the others in the next run when its time is over, the oldest first', async () => {
    const { run, conversation, sessions, counted } = await load();
    for (const n of [1, 2, 3]) { conversation(n, `2026-12-2${4 - n}T08:00:00Z`); transcript(n); }
    expect(await run({ maxMs: 0 })).toMatchObject({ done: false, remaining: 2, sessions: 1 });
    expect(sessions()).toEqual([id(3)]);
    expect(await run()).toMatchObject({ done: true, remaining: 0, sessions: 2 });
    expect(await counted()).toEqual(times(3));
  });

  it('takes a transcript that could not be read in a later run, and the others meanwhile', async () => {
    const { run, conversation, counted } = await load();
    for (const n of [1, 2]) { conversation(n, `2026-12-2${n}T08:00:00Z`); transcript(n); }
    chmodSync(transcriptPath(`${id(1)}.jsonl`), 0o000);
    expect(await run()).toMatchObject({ done: false, sessions: 1, errors: [{ path: transcriptPath(`${id(1)}.jsonl`) }] });
    chmodSync(transcriptPath(`${id(1)}.jsonl`), 0o600);
    expect(await run()).toMatchObject({ done: true, sessions: 1, errors: [] });
    expect(await counted()).toEqual(times(2));
  });

  it('finishes a session after a stop in the middle', async () => {
    const { db, run, conversation, counted } = await load();
    conversation(1, '2026-12-20T08:00:00Z');
    transcript(1);
    transcript(1, { file: `${id(1)}/subagents/agent-a.jsonl`, ids: 'sub_' });
    db.exec("CREATE TRIGGER stop BEFORE INSERT ON cost_events WHEN NEW.request_id LIKE 'sub_%' BEGIN SELECT RAISE(ABORT, 'stopped'); END");
    expect(await run()).toMatchObject({ done: false, requests: 8 });
    db.exec('DROP TRIGGER stop');
    expect(await run()).toMatchObject({ done: true, requests: 8 });
    expect(await counted()).toEqual(times(2));
  });

  it('counts each request once while the real recorder reads the same transcript', async () => {
    const { run, counted } = await load();
    const all = [1, 2, 3, 4];
    for (const n of all) { registered(`agent-pan-700${n}`, n, '2026-12-20T08:00:00.000Z'); transcript(n); }
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC_|OVERDECK_)/.test(name)));
    const record = (n: number) => new Promise<number | null>((ended, failed) => {
      const child = spawn(process.execPath, ['--import', pathToFileURL(join(REPO, 'node_modules/tsx/dist/loader.mjs')).href, join(REPO, 'sync-sources/hooks/record-cost-event.ts')], {
        cwd: home, stdio: ['pipe', 'ignore', 'inherit'],
        env: { ...env, HOME: home, OVERDECK_HOME: join(home, '.overdeck'), OVERDECK_AGENT_ID: `agent-pan-700${n}`, OVERDECK_ISSUE_ID: 'PAN-7001' },
      });
      child.on('error', failed).on('close', ended);
      child.stdin.end(JSON.stringify({ session_id: id(n), transcript_path: transcriptPath(`${id(n)}.jsonl`), hook_event_name: 'Stop' }));
    });
    const recorders = all.map(record);
    let ended = false;
    const waited = Promise.all(recorders).then((codes) => { ended = true; return codes; });
    // Again and again until the recorders are through, so that the two meet at different points.
    while (!ended) {
      await run({ maxMs: 0 });
      await new Promise((turn) => setImmediate(turn)); // else the end of a recorder is never seen
    }
    expect(await waited).toEqual([0, 0, 0, 0]);
    await run();
    expect(await counted()).toEqual(times(4));
  });
});
