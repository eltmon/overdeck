/**
 * PAN-8105: replays keyed delivery schedules through the real
 * `deliverAgentMessage`, the real supervisor server and the real tmux tier.
 * Needs no agent, terminal, socket or network.
 *
 * BLOOD_SUPERVISOR_JOBS=<file> replays the jobs in that file (a trace and the
 * planted defect of its transport) in place of the scenarios, and
 * BLOOD_SUPERVISOR_EXPORT=1 prints one row for each replay on one marked line.
 * The test never writes a tracked file.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import type * as http from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT, currentWorld, replayTrace, ROWS_MARK, type Defect, type ReplayRow, type Trace } from '../../benchmarks/blood/supervisor/harness.js';
import { PAYLOAD } from '../../benchmarks/blood/delivery/fake-tmux.js';
import { assertTraces, parseActions, SITUATIONS } from '../../benchmarks/blood/supervisor/trace.mjs';
import { deliverAgentMessage } from '../../src/lib/agents/delivery.js';
import { createPtySupervisorServer } from '../../src/lib/channels/pty-supervisor.js';
import { getOverdeckHome } from '../../src/lib/paths.js';
import { resetPromptGuard } from '../../src/lib/terminal-backends/prompt-guard.js';

const { refusedCalls, refuseAll } = vi.hoisted(() => {
  const refusedCalls: string[] = [];
  /** Every function of the module throws, so a mistyped mock path cannot reach a real terminal (hazard H1). */
  const refuseAll = (actual: Record<string, unknown>) => Object.fromEntries(Object.entries(actual).map(([name, value]) => (
    typeof value !== 'function' ? [name, value] : [name, () => { refusedCalls.push(name); throw new Error(`The replay starts no process: ${name}`); }])));
  return { refusedCalls, refuseAll };
});
vi.mock('child_process', async (original) => { const all = refuseAll(await original()); return { ...all, default: all }; });
vi.mock('node:child_process', async (original) => { const all = refuseAll(await original()); return { ...all, default: all }; });
vi.mock('@lydell/node-pty', () => ({ spawn: () => { throw new Error('The replay starts no terminal.'); } }));

const world = async () => (await import('../../benchmarks/blood/supervisor/harness.js')).currentWorld();
vi.mock('node:http', async (original) => ({
  ...await original<typeof http>(),
  request: (options: http.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => currentWorld().request(options, onResponse),
  createServer: (handler: http.RequestListener) => currentWorld().createServer(handler),
}));
vi.mock('../../src/lib/tmux.js', async () => {
  const { Effect } = await import('effect');
  return {
    tmuxExecAsync: async (args: string[]) => (await world()).tmuxExec(args),
    capturePane: async () => (await world()).capturePane(),
    sessionExists: () => Effect.promise(() => currentWorld().sessionExists()),
    isPaneDead: () => Effect.succeed(false),
    validateSessionName: () => undefined,
  };
});
vi.mock('../../src/lib/overdeck/message-origins.js', () => ({ recordMessageOrigin: () => 1, forgetMessageOrigin: () => undefined }));
const { memoryFiles } = vi.hoisted(() => ({
  /** File calls take no real time, so a schedule never depends on the disk (PRD D-3). */
  memoryFiles: (actual: Record<string, unknown>) => {
    const load = async () => (await import('../../benchmarks/blood/supervisor/harness.js')).currentWorld();
    const all = {
      ...actual,
      readFile: async (path: string) => (await load()).readFile(path),
      writeFile: async (path: string, text: string) => { (await load()).files.set(path, text); },
      appendFile: async () => undefined,
      mkdir: async () => undefined,
      chmod: async () => undefined,
      unlink: async () => undefined,
    };
    return { ...all, default: all };
  },
}));
vi.mock('fs/promises', async (original) => memoryFiles(await original()));
vi.mock('node:fs/promises', async (original) => memoryFiles(await original()));

const actualHttp = await vi.importActual<typeof http>('node:http');
const scenarios = JSON.parse(readFileSync(new URL('../../benchmarks/blood/supervisor/scenarios.json', import.meta.url), 'utf8')) as Trace[];
const socketPath = join(getOverdeckHome(), 'sockets', `pty-${AGENT}.sock`);
const subject = {
  deliverAgentMessage,
  createPtySupervisorServer,
  resetPromptGuard,
  setSocketPath: (present: boolean) => {
    if (present) writeFileSync(socketPath, '');
    else if (existsSync(socketPath)) unlinkSync(socketPath);
  },
};
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const replay = async (trace: Trace, defect: Defect = 'none') => {
  const row = await replayTrace(subject, actualHttp, trace, advance, defect);
  expect(refusedCalls).toEqual([]);
  return row;
};
const variant = (id: string, lines: string[]): Trace => ({ ...scenarios[0]!, id, actions: parseActions(lines) as Trace['actions'] });
const rows: ReplayRow[] = [];

beforeAll(() => {
  process.env['OVERDECK_TERMINAL_BACKEND'] = 'tmux';
  delete process.env['OVERDECK_AGENT_ID'];
  mkdirSync(join(getOverdeckHome(), 'sockets'), { recursive: true });
  mkdirSync(join(getOverdeckHome(), 'agents', AGENT), { recursive: true });
  writeFileSync(join(getOverdeckHome(), 'agents', AGENT, 'state.json'), JSON.stringify({
    id: AGENT, issueId: 'PAN-0', workspace: '/synthetic', harness: 'claude-code', role: 'work', model: 'synthetic', status: 'running', startedAt: '2026-01-01T00:00:00.000Z',
  }));
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.stubGlobal('fetch', (url: unknown) => currentWorld().fetch(url));
  // The supervisor repeats each message on its own stdout and warns about each retry.
  const write = process.stdout.write.bind(process.stdout);
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string, ...rest: never[]) => (chunk === `${PAYLOAD}\n` ? true : write(chunk, ...rest))) as typeof process.stdout.write);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const jobFile = process.env['BLOOD_SUPERVISOR_JOBS'];
if (jobFile) {
  it('replays every trace of the file', { timeout: 100_000 }, async () => {
    const jobs = JSON.parse(readFileSync(jobFile, 'utf8')) as { trace: Trace; defect: Defect }[];
    for (const { trace, defect } of jobs) rows.push(await replay(assertTraces([trace])[0] as Trace, defect));
    expect(rows).toHaveLength(jobs.length);
  });
} else {
  describe('scenarios through the real caller and the real supervisor', () => {
    it.each(assertTraces(scenarios) as Trace[])('$id', async (scenario) => {
      const row = await replay(scenario);
      rows.push(row);
      expect(row.divergence).toBeNull();
      expect(row.steps).toBe(scenario.actions.length);
      // A trace that breaks a rule is compared by run.mjs and never passes here as if it were right.
      if (scenario.expect.rules.length > 0) return;
      expect({ events: row.events, post: row.post, probe: row.probe, rules: row.rules }).toEqual(scenario.expect);
    });

    it('gives the same rows 20 times in one process', { timeout: 60_000 }, async () => {
      expect(rows.map((row) => row.id).sort()).toEqual([...SITUATIONS].sort());
      const first = JSON.stringify(rows);
      for (let repetition = 0; repetition < 20; repetition += 1) {
        const again: ReplayRow[] = [];
        for (const scenario of scenarios) again.push(await replay(scenario));
        expect(JSON.stringify(again)).toBe(first);
      }
    });
  });

  describe('the harness', () => {
    it('reports a step that the real code does not offer', async () => {
      const row = await replay(variant('early-fallback', ['A start', 'A fallback']));
      expect(row.divergence).toEqual({ seq: 2, wanted: 'A fallback', offered: ['A token', 'B start'] });
      expect(row.probe).toBeNull();
    });

    it('refuses a deadline while another timer would run first', async () => {
      const row = await replay(variant('early-timeout', ['A start', 'A token', 'A connect', 'A timeout']));
      expect(row.divergence).toMatchObject({ seq: 4, wanted: 'A timeout' });
    });

    it('fails on a deadline that the schedule did not ask for', async () => {
      // Each missing echo takes 5.55 s, so the third one ends after the deadline of A.
      const row = await replay(variant('late-owner', [
        'A start', 'A token', 'A connect', 'B start', 'B token', 'B connect', 'S echo missing', 'S echo missing', 'B reply', 'B fallback', 'B start', 'B token', 'B connect', 'S echo missing',
      ]));
      expect(row.divergence).toMatchObject({ seq: 14, wanted: 'no deadline', offered: ['A1 timeout'] });
    });

    it('refuses an unknown PTY write, tmux command, fetch and process', async () => {
      const first = scenarios[0]!;
      const unknownWrite = { ...subject, createPtySupervisorServer: ((agentId: string, child: { write(data: string): void }, deps: never) => (
        createPtySupervisorServer(agentId, { ...child, write: () => child.write('ls') } as never, deps))) as never };
      await expect(replayTrace(unknownWrite, actualHttp, first, advance)).rejects.toThrow('does not know this input');
      const calling = (call: () => unknown) => ({ ...subject, deliverAgentMessage: async () => { try { await call(); } catch { /* the real code may hide it */ } return { ok: true, path: 'tmux' }; } });
      await expect(replayTrace(calling(async () => currentWorld().tmuxExec(['kill-server'])), actualHttp, first, advance)).rejects.toThrow('does not know this command');
      await expect(replayTrace(calling(() => fetch('http://127.0.0.1:3011/api/issues')), actualHttp, first, advance)).rejects.toThrow('unexpected fetch');
      const { execFile } = await import('node:child_process');
      expect(() => execFile('tmux', () => undefined)).toThrow('starts no process');
      expect(refusedCalls.splice(0)).toEqual(['execFile']);
    });

    it('shows each planted transport defect, and the healthy transport does not have it', async () => {
      const cases: [Defect, string, string[]][] = [
        ['reservation-bypassed', 'duplicate-across-callers', ['A start', 'A token', 'A connect', 'S echo', 'S presence', 'A reply', 'B start', 'B token', 'B connect']],
        ['lost-reply-as-refused', 'crossed-after-ambiguous', ['A start', 'A token', 'A connect', 'S echo', 'S presence', 'A reply lost']],
        ['reservation-kept', 'reservation-leak', ['A start', 'A token', 'A connect', 'S echo']],
      ];
      for (const [defect, rule, lines] of cases) {
        const trace = variant(defect, defect === 'reservation-bypassed' ? [...lines, 'S echo'] : lines);
        expect((await replay(trace, defect)).rules, defect).toContain(rule);
        expect((await replay(variant(`${defect}-healthy`, lines))).rules, defect).toEqual([]);
      }
    });
  });
}

afterAll(() => {
  if (process.env['BLOOD_SUPERVISOR_EXPORT'] === '1') console.log(`${ROWS_MARK}${JSON.stringify(rows)}`);
});
