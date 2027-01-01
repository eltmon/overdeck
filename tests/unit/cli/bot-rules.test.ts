/** PAN-8192: `pan bot rule` against a fake dashboard. */
import { describe, expect, it } from 'vitest';

import { type BotRuleOptions, runBotRuleAction, runBotRuleAdd, runBotRuleEdit, runBotRuleList, runBotRuleRooms, runBotRuleShow, triggerOf } from '../../../src/cli/commands/bot-rules.js';
import type { BotCliDeps } from '../../../src/cli/commands/bot-shared.js';

const PREVIEW = {
  when: 'Every day at 09:00 (UTC)', nextFires: [{ at: '2027-03-12T09:00:00.000Z', local: 'Fri, Mar 12, 2027, 09:00 UTC' }], precheck: null, actions: ['Answer in its chat'],
  destination: { label: 'Home', readers: ['You'] }, runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, cost: { runsPerWeek: 7, usdPerRun: null }, digest: null,
};
const RULE = { id: 'mbr_1', name: 'Report', trigger: { kind: 'cron', cron: '0 9 * * *', timeZone: 'UTC' }, task: 'Write it.', botName: 'Ops', owner: { label: 'You' }, state: 'draft', version: 3, projectKey: 'overdeck', nextFireAt: null, lastRun: null };
const DETAIL = { rule: RULE, preview: PREVIEW, runs: [], history: [], mayConfirm: false };

function dashboard(answers: Record<string, unknown>) {
  const calls: { path: string; body?: any }[] = [];
  const [out, err]: string[][] = [[], []];
  const deps: BotCliDeps = {
    async callDashboard(path, init) {
      calls.push({ path, ...(init.body === undefined ? {} : { body: init.body }) });
      const answer = answers[`${init.method} ${path}`];
      return new Response(JSON.stringify(answer ?? { error: 'no such route', code: 'missing' }), { status: answer === undefined ? 404 : 200 });
    },
    stdout: (line) => { out.push(line); }, stderr: (line) => { err.push(line); }, env: {}, cwd: '/', now: () => 0,
  };
  return { deps, calls, out, err };
}
const FIND = { 'GET /api/managed-bots/find?bot=ops&kind=managed': { bot: { id: 'mb_1' } } };

describe('pan bot rule', () => {
  it('reads one time from the options', () => {
    const cases: [BotRuleOptions, unknown][] = [
      [{ once: '2027-01-31T09:00:00Z' }, { kind: 'once', at: '2027-01-31T09:00:00Z' }],
      [{ every: '6h' }, { kind: 'interval', minutes: 360 }],
      [{ hourly: true }, { kind: 'hourly' }],
      [{ weekdays: '09:00', timeZone: 'UTC' }, { kind: 'weekdays', time: '09:00', timeZone: 'UTC' }],
      [{ weekly: 'Friday 16:00' }, { kind: 'weekly', day: 'fri', time: '16:00' }],
      [{ cron: '0 9 * * 1-5' }, { kind: 'cron', cron: '0 9 * * 1-5' }],
      [{ on: 'github', event: ['review.approved'], actor: ['ada'], branch: [] }, { kind: 'event', source: 'github', events: ['review.approved'], actors: ['ada'] }],
      [{ event: [], actor: [] }, undefined],
    ];
    for (const [options, trigger] of cases) expect(triggerOf(options)).toEqual(trigger);
    for (const options of [{ every: 'often' }, { weekly: '16:00' }, { daily: '09:00', hourly: true }, { timeZone: 'UTC' }, { event: ['review.approved'] }, { on: 'chat', daily: '09:00' }]) expect(typeof triggerOf(options)).toBe('string');
  });

  it('previews without saving, and saves a draft that says where to confirm it', async () => {
    const shown = dashboard({ ...FIND, 'POST /api/managed-bots/mb_1/rules/preview': { fields: { ...RULE }, preview: PREVIEW } });
    expect(await runBotRuleAdd(shown.deps, 'ops', { name: 'Report', task: 'Write it.', daily: '09:00', preview: true })).toBe(0);
    expect(shown.calls[1]).toEqual({ path: '/api/managed-bots/mb_1/rules/preview', body: { name: 'Report', task: 'Write it.', trigger: { kind: 'daily', time: '09:00' } } });
    expect(shown.out.join('\n')).toContain('Next:      Fri, Mar 12, 2027, 09:00 UTC');

    const saved = dashboard({ ...FIND, 'POST /api/managed-bots/mb_1/rules': DETAIL });
    expect(await runBotRuleAdd(saved.deps, 'ops', { name: 'Report', task: 'Write it.', daily: '09:00', allow: ['items'], newChat: true })).toBe(0);
    expect(saved.calls[1]!.body).toMatchObject({ actions: ['items'], destination: { kind: 'new' }, operationId: expect.any(String) });
    expect(saved.out[0]).toContain('confirm it on the Bots page');
  });

  it('sends the version it read, and never confirms a rule itself', async () => {
    const answers = { 'GET /api/managed-bots/rules/mbr_1': DETAIL, 'POST /api/managed-bots/rules/mbr_1/change': DETAIL };
    const edited = dashboard(answers);
    expect(await runBotRuleEdit(edited.deps, 'mbr_1', { task: 'More.', precheck: 'none', clearAllow: true })).toBe(0);
    expect(edited.calls[1]!.body).toMatchObject({ action: 'edit', version: 3, task: 'More.', precheck: null, actions: [] });

    const enabled = dashboard(answers);
    expect(await runBotRuleAction(enabled.deps, 'mbr_1', 'enable', {})).toBe(1);
    expect(enabled.calls).toEqual([{ path: '/api/managed-bots/rules/mbr_1' }]);
    expect(enabled.err.join('\n')).toContain('The shell cannot confirm a rule.');
    expect(await runBotRuleEdit(dashboard({}).deps, 'mbr_1', {})).toBe(1);
  });

  it('shows what became of an answer apart from its run, and stops one run', async () => {
    const run = { id: 'mbrun_1', dueAt: '2027-03-12T09:00:00.000Z', state: 'finished', reason: null, delivery: { state: 'blocked', to: '#dev in Slack', reason: 'Work from this chat is switched off in the settings.', nextAt: null } };
    const { deps, calls, out } = dashboard({ 'GET /api/managed-bots/rules/mbr_1': { ...DETAIL, runs: [run] }, 'POST /api/managed-bots/rules/mbr_1/change': DETAIL });
    expect(await runBotRuleShow(deps, 'mbr_1', {})).toBe(0);
    expect(out.join('\n')).toContain('2027-03-12T09:00:00.000Z  finished  mbrun_1\n    Answer to #dev in Slack: blocked. Work from this chat is switched off in the settings.');
    expect(await runBotRuleAction(deps, 'mbr_1', 'cancel', {}, 'mbrun_1')).toBe(0);
    expect(calls.at(-1)!.body).toEqual({ action: 'cancel', version: 3, run: 'mbrun_1', operationId: expect.any(String) });
  });

  it('answers in a thread of a connected chat that it lists', async () => {
    const room = { door: 'slack', key: 'T1|C1-1700000000.000100', label: '#dev in Slack', about: null, projectKey: 'site', usedAt: '2027-03-12T09:00:00.000Z' };
    const { deps, calls, out, err } = dashboard({ ...FIND, 'GET /api/managed-bots/rules/rooms': { rooms: [room] }, 'POST /api/managed-bots/mb_1/rules': DETAIL });
    expect(await runBotRuleRooms(deps, {})).toBe(0);
    expect(out[1]).toContain('slack:T1|C1-1700000000.000100');
    const fields = { name: 'Report', task: 'Write it.', daily: '09:00' };
    expect(await runBotRuleAdd(deps, 'ops', { ...fields, room: 'slack:T1|C1-1700000000.000100' })).toBe(0);
    expect(calls.at(-1)!.body).toMatchObject({ destination: { kind: 'room', door: 'slack', key: room.key } });
    for (const wrong of [{ room: '#dev' }, { room: 'slack:T1', home: true }]) expect(await runBotRuleAdd(deps, 'ops', { ...fields, ...wrong })).toBe(1);
    expect(err).toHaveLength(2);
  });

  it('lists the rules', async () => {
    const { deps, out } = dashboard({ 'GET /api/managed-bots/rules': { rules: [RULE] } });
    expect(await runBotRuleList(deps, {})).toBe(0);
    expect(out[1]).toBe('Report  Ops  draft  -     -         mbr_1');
  });
});
