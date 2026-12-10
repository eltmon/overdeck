/**
 * PAN-6364: `pan bot tasks` and `pan bot task` against a mocked
 * `callDashboard` — the path each sends, the table and JSON output, the
 * report summary, and the refusal lines. `now` is injected.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import type { BotCliDeps, BotTaskRow } from '../../../src/cli/commands/bot-shared.js';

const { ageText, reportSummary, runBotTasks } = await import('../../../src/cli/commands/bot-tasks.js');

type Call = { path: string; init: { method: string; body?: unknown } };

const CLIENT_A = 'odc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLIENT_B = 'odc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const T0 = Date.parse('2026-12-09T12:00:00.000Z');
const HOUR = 3_600_000;

let calls: Call[];
let stdout: string[];
let stderr: string[];
let answer: (call: Call) => Response;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const deps: BotCliDeps = {
  callDashboard: async (path, init) => {
    const call = { path, init };
    calls.push(call);
    return answer(call);
  },
  stdout: (line) => { stdout.push(line); },
  stderr: (line) => { stderr.push(line); },
  env: {},
  cwd: '/work/space',
  now: () => T0,
};

function row(overrides: Partial<BotTaskRow> = {}): BotTaskRow {
  return {
    id: 'bt_0123456789abcdef',
    bot: { clientId: CLIENT_A, name: 'Grok Bot' },
    sender: { kind: 'conversation', id: 'video-chat', label: 'video-chat' },
    status: 'queued',
    text: 'post this',
    files: [],
    createdAt: new Date(T0 - 2 * HOUR).toISOString(),
    expiresAt: new Date(T0 + 166 * HOUR).toISOString(),
    claimedAt: null,
    reportedAt: null,
    report: null,
    delivery: { state: 'pending', error: null },
    ...overrides,
  };
}

beforeEach(() => {
  calls = [];
  stdout = [];
  stderr = [];
  answer = () => json({ tasks: [] });
});

describe('ageText and reportSummary (PAN-6364 WI-2, ac1)', () => {
  it('names the age in its largest whole unit', () => {
    const at = (ms: number) => ageText(new Date(T0 - ms).toISOString(), T0);
    expect(at(59_000)).toBe('59s');
    expect(at(61_000)).toBe('1m');
    expect(at(2 * HOUR)).toBe('2h');
    expect(at(47 * HOUR)).toBe('47h');
    expect(at(49 * HOUR)).toBe('2d');
  });

  it('summarizes the report on one line of at most 60 characters', () => {
    expect(reportSummary(row())).toBe('-');
    expect(reportSummary(row({ status: 'failed', report: { text: null, links: [], reason: 'quota' } }))).toBe('failed: quota');
    expect(reportSummary(row({ status: 'done', report: { text: 'Posted.\nmore', links: ['https://a', 'https://b'], reason: null } })))
      .toBe('Posted. (2 links)');
    const long = reportSummary(row({ status: 'done', report: { text: 'x'.repeat(100), links: [], reason: null } }));
    expect(long).toHaveLength(60);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('pan bot tasks (PAN-6364 WI-2)', () => {
  it('sends a client id as the server filter and matches any other --bot by name (ac2)', async () => {
    await expect(runBotTasks(deps, { bot: CLIENT_A })).resolves.toBe(0);
    expect(calls).toEqual([{ path: `/api/bot-tasks?bot=${CLIENT_A}`, init: { method: 'GET' } }]);

    calls = [];
    stdout = [];
    answer = () => json({ tasks: [
      row({ id: 'bt_aaaaaaaaaaaaaaaa' }),
      row({ id: 'bt_bbbbbbbbbbbbbbbb', bot: { clientId: CLIENT_B, name: 'ChatGPT' } }),
    ] });
    await expect(runBotTasks(deps, { bot: 'grok bot' })).resolves.toBe(0);
    expect(calls).toEqual([{ path: '/api/bot-tasks', init: { method: 'GET' } }]);
    expect(stdout).toHaveLength(2);
    expect(stdout[1]).toContain('bt_aaaaaaaaaaaaaaaa');
    expect(stdout.join('\n')).not.toContain('ChatGPT');
  });

  it('prints a table, JSON, or the empty line (ac3)', async () => {
    const rows = [
      row({ id: 'bt_aaaaaaaaaaaaaaaa' }),
      row({ id: 'bt_bbbbbbbbbbbbbbbb', status: 'done', report: { text: 'Posted.', links: ['https://x'], reason: null } }),
    ];
    answer = () => json({ tasks: rows });
    await expect(runBotTasks(deps, {})).resolves.toBe(0);
    expect(stdout).toEqual([
      'ID                   STATUS  BOT       SENDER      AGE  REPORT',
      'bt_aaaaaaaaaaaaaaaa  queued  Grok Bot  video-chat  2h   -',
      'bt_bbbbbbbbbbbbbbbb  done    Grok Bot  video-chat  2h   Posted. (1 link)',
    ]);
    expect(stdout[0]!.startsWith('ID')).toBe(true);
    expect(stdout[0]).toContain('STATUS  BOT');

    stdout = [];
    await expect(runBotTasks(deps, { json: true })).resolves.toBe(0);
    expect(JSON.parse(stdout.join('\n'))).toEqual(rows);

    stdout = [];
    answer = () => json({ tasks: [] });
    await expect(runBotTasks(deps, {})).resolves.toBe(0);
    expect(stdout).toEqual(['No bot tasks.']);
  });

  it('prints a refusal with its code and exits 1 (ac3)', async () => {
    answer = () => json({ error: 'only an agent, a conversation or the operator can send bot tasks', code: 'sender-not-allowed' }, 403);
    await expect(runBotTasks(deps, {})).resolves.toBe(1);
    expect(stderr).toEqual(['only an agent, a conversation or the operator can send bot tasks (sender-not-allowed)']);
  });
});
