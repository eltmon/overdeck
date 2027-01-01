/** PAN-8192 WI-3: the rules of managed bots and their runs, against a small in-memory server. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { managedBotRuleWhen, type ManagedBotChatView, type ManagedBotEntry, type ManagedBotRule, type ManagedBotRuleDetail, type ManagedBotRulePreview, type ManagedBotRuleRun } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { ConversationScheduleDialog } from '../../chat/ConversationScheduleDialog';
import { DialogProvider } from '../../DialogProvider';
import { HistoryManagedBotAutomation, ManagedBotRulesEntry } from '../automation-history';
import { UNREACHABLE } from '../managedBotsApi';

const AT = '2026-12-31T12:00:00.000Z';
const HEAD = '4f1c2ab'.padEnd(40, '0');
const RUNTIME = { harness: 'claude-code' as const, model: 'claude-sonnet-5-6', effort: 'high' as const };
const ROOM = { kind: 'room' as const, door: 'slack' as const, key: 'T1|C1-1700000000.000100', label: '#dev in Slack' };
const bot = (id: string, name: string, projects: string[]): ManagedBotEntry => ({
  kind: 'managed', id, qualifiedId: `env/${id}`, ownerId: 'operator:env', hostId: 'env', hostLabel: 'Desk', handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
  runtime: RUNTIME, projects, skills: [], status: 'active', revision: 1, createdAt: AT, updatedAt: AT, pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0,
});
const rule = (id: string, name: string, over: Partial<ManagedBotRule> = {}): ManagedBotRule => ({
  id, name, botId: 'mb_ops', botName: 'Ops', state: 'enabled', version: 3, approvedVersion: 3, trigger: { kind: 'cron', cron: '0 9 * * 1-5', timeZone: 'UTC' }, task: 'Write what changed.', projectKey: 'site',
  precheck: null, actions: [], destination: { kind: 'home' }, owner: { kind: 'operator', id: 'env', label: 'You' }, mine: true, proposedByBot: false, nextFireAt: '2027-01-04T09:00:00.000Z', lastRun: null, createdAt: AT, updatedAt: AT, ...over,
});
const run = (id: string, over: Partial<ManagedBotRuleRun> = {}): ManagedBotRuleRun => ({
  id, ruleId: 'mbr_1', ruleVersion: 3, cause: 'schedule', state: 'finished', subject: null, code: null, reason: null, dueAt: AT, updatedAt: AT, chat: 'mbc_9', delivery: null, ...over,
});
const preview = (of: ManagedBotRule): ManagedBotRulePreview => ({
  when: managedBotRuleWhen(of.trigger), nextFires: [{ at: '2027-01-04T09:00:00.000Z', local: 'Mon, Jan 4, 2027, 09:00 UTC' }], precheck: null, actions: ['Answer in its chat'],
  destination: of.destination.kind === 'room' ? { label: 'The thread #dev in Slack', readers: ['Everybody who can read #dev in Slack'] } : { label: 'Home', readers: ['You'] },
  runtime: RUNTIME, cost: { runsPerWeek: 5, usdPerRun: 0.25 }, digest: mayConfirm ? `digest-${of.version}` : null,
});

let rules: ManagedBotRule[];
let runs: ManagedBotRuleRun[];
let chats: ManagedBotChatView[];
let posts: { path: string; body: any }[];
let mayConfirm: boolean;
let down: boolean;
let loseAnswer: boolean;
let refusal: { status: number; body: object } | null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const detailOf = (of: ManagedBotRule): ManagedBotRuleDetail => ({
  rule: of, preview: preview(of), runs: runs.filter(({ ruleId }) => ruleId === of.id), mayConfirm, history: [{ seq: 1, version: 1, action: 'create', to: 'draft', by: 'You', at: AT }],
});

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (down) throw new TypeError('Failed to fetch');
  const { pathname } = new URL(String(input), 'http://localhost');
  if ((init?.method ?? 'GET') === 'GET') {
    if (pathname === '/api/managed-bots') return json({ bots: [bot('mb_ops', 'Ops', ['site', 'docs']), bot('mb_docs', 'Docs', ['docs'])], mayManage: mayConfirm });
    if (pathname === '/api/managed-bots/rules') return json({ rules });
    if (pathname === '/api/managed-bots/rules/rooms') return json({ rooms: [{ door: ROOM.door, key: ROOM.key, label: ROOM.label, about: 'PAN-12', projectKey: 'docs', usedAt: AT }] });
    if (pathname === '/api/managed-bots/chats') return json({ chats });
    if (pathname.endsWith('/schedules')) return json({ schedules: [] });
    const found = rules.find(({ id }) => pathname === `/api/managed-bots/rules/${id}`);
    return found ? json(detailOf(found)) : json({ error: 'There is no such rule.', code: 'unknown-rule' }, 404);
  }
  const body = JSON.parse(String(init?.body));
  posts.push({ path: pathname, body });
  if (loseAnswer) { loseAnswer = false; throw new TypeError('Failed to fetch'); }
  if (refusal) return json(refusal.body, refusal.status);
  const { action, version: _version, operationId: _operation, project, digest: _digest, run: runId, ...fields } = body;
  const filled = { ...fields, ...(project === undefined ? {} : { projectKey: project }), ...(fields.trigger?.kind === 'daily' ? { trigger: { kind: 'cron', cron: '0 9 * * *', timeZone: 'UTC' } } : fields.trigger?.kind === 'event' ? { trigger: { events: [], actors: [], branches: [], ...fields.trigger } } : {}) };
  if (pathname.endsWith('/rules/preview')) return json({ fields: filled, preview: preview(rule('', '', filled)) });
  if (pathname.endsWith('/rules')) {
    rules = [...rules, rule('mbr_new', '', { ...filled, state: 'draft', version: 1, nextFireAt: null })];
    return json(detailOf(rules.at(-1)!), 201);
  }
  const id = pathname.split('/')[4]!;
  if (action === 'remove') { rules = rules.filter((entry) => entry.id !== id); return json({ removed: true }); }
  const change = { edit: { ...filled, state: 'draft' }, enable: { state: 'enabled' }, pause: { state: 'paused', nextFireAt: null } }[action as string] as Partial<ManagedBotRule> | undefined;
  rules = rules.map((entry) => (entry.id === id ? { ...entry, ...change, version: entry.version + (action === 'edit' ? 1 : 0) } : entry));
  if (action === 'cancel') runs = runs.map((entry) => (entry.id !== runId ? entry : entry.delivery?.state === 'pending' ? { ...entry, delivery: { ...entry.delivery, state: 'canceled', reason: null, nextAt: null } } : entry.delivery?.state === 'unknown' ? { ...entry, delivery: { ...entry.delivery, nextAt: null } } : { ...entry, state: 'canceled' }));
  if (action === 'run' || action === 'rerun') runs = [run(`mbrun_${runs.length + 1}`, { cause: 'manual', state: 'due', chat: null }), ...runs];
  return json(detailOf(rules.find((entry) => entry.id === id)!));
}

let client: QueryClient;
function show(ui = <HistoryManagedBotAutomation />, address = '/bots?view=rules') {
  window.history.replaceState(null, '', address);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}
const poll = () => act(async () => { await client.refetchQueries(); });
const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const open = async (name: string) => { await click(`Details of ${name}`); await screen.findByTestId('bot-rule-preview'); };
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const shownRuns = () => screen.getAllByTestId('bot-rule-run').map((row) => [row.dataset['state'], within(row).queryByTestId('bot-rule-delivery')?.textContent ?? null]);

beforeEach(() => {
  rules = [rule('mbr_1', 'Morning report')];
  runs = []; chats = []; posts = []; mayConfirm = true; down = false; loseAnswer = false; refusal = null;
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('history.ac1', () => {
  it('shows the one catch-up after a day offline, what was skipped, and a result that came after a restart once', async () => {
    runs = [run('mbrun_2', { state: 'admitted' }), run('mbrun_1', { state: 'skipped', code: 'missed', reason: 'Overdeck was off. 3 earlier times were skipped.', chat: null })];
    rules = [rule('mbr_1', 'Morning report', { lastRun: runs[0]! })];
    show();
    expect((await screen.findByTestId('bot-rule-times')).textContent).toMatch(/^Next: .*2027.* · Last: .*2026.*, the bot has it$/);
    await open('Morning report');
    expect(shownRuns()).toEqual([['admitted', null], ['skipped', null]]);
    expect(screen.getByText('Overdeck was off. 3 earlier times were skipped.')).toBeTruthy();

    down = true;
    await poll();
    expect((await screen.findByRole('alert')).textContent).toContain(`These rules may be old. ${UNREACHABLE}`);
    expect(shownRuns()).toHaveLength(2);
    down = false;
    runs = [{ ...runs[0]!, state: 'finished' }, runs[1]!];
    await poll();
    await waitFor(() => expect(shownRuns()).toEqual([['finished', null], ['skipped', null]]));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Open the chat/ }));
    expect(window.location.search).toBe('?bot=mb_ops&chat=mbc_9');
    expect(posts).toEqual([]);
  });

  it('sends a change that got no answer again with the same id', async () => {
    show();
    await open('Morning report');
    loseAnswer = true;
    await click('Run now: Morning report');
    expect((await screen.findByText(UNREACHABLE)).getAttribute('role')).toBe('alert');
    await click('Run now: Morning report');
    await screen.findByText('It runs now.');
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
    expect(posts[0]).toMatchObject({ path: '/api/managed-bots/rules/mbr_1/change', body: { action: 'run', version: 3, operationId: expect.any(String) } });
    await waitFor(() => expect(shownRuns()).toEqual([['due', null]]));
  });
});

describe('history.ac2', () => {
  it('can stop the next try of an answer that may be there, and says that a pause keeps the answers of a thread back', async () => {
    rules = [rule('mbr_1', 'Checks', { destination: ROOM })];
    runs = [run('mbrun_1', { delivery: { state: 'unknown', to: ROOM.label, reason: null, nextAt: AT } })];
    show();
    await open('Checks');
    await click(/^Do not send it again: /);
    await screen.findByText('It is not sent again. It may be there already.');
    expect(posts.at(-1)!.body).toMatchObject({ action: 'cancel', run: 'mbrun_1' });
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Do not send it/ })).toBeNull());
    await click('Pause: Checks');
    await screen.findByText('“Checks” is paused. A run that has begun goes on, but its answer stays in its chat here.');
  });

  it('says that an answer for a place that is refused now went nowhere, and shows a canceled run apart from its answer', async () => {
    rules = [rule('mbr_1', 'Checks', { destination: ROOM })];
    const delivery = { to: ROOM.label, nextAt: null, reason: null };
    runs = [
      run('mbrun_4', { state: 'admitted', subject: { event: 'check.failed', actor: 'ada', ref: 'example/site#7', branch: 'feature/a', head: HEAD, url: 'https://github.com/example/site/pull/7' } }),
      run('mbrun_3', { delivery: { ...delivery, state: 'pending', reason: 'The connected chat is not reached now.', nextAt: AT } }),
      run('mbrun_2', { delivery: { ...delivery, state: 'blocked', reason: 'Work from this chat is switched off in the settings.' } }),
      run('mbrun_1', { delivery: { ...delivery, state: 'delivered' } }),
    ];
    show();
    await open('Checks');
    expect(screen.getByText('Everybody who can read #dev in Slack')).toBeTruthy();
    expect(shownRuns()).toEqual([
      ['admitted', null],
      ['finished', expect.stringMatching(/^Answer to #dev in Slack: waits to be sent\. The connected chat is not reached now\. Overdeck tries again at .*2026.*\.$/)],
      ['finished', 'Answer to #dev in Slack: not sent, here or anywhere else. Work from this chat is switched off in the settings.'],
      ['finished', 'Answer to #dev in Slack: delivered.'],
    ]);
    expect(screen.getByText(/^Because checks fail, by ada, about example\/site#7 at commit 4f1c2ab, on feature\/a\./)).toBeTruthy();

    await click(/^Cancel the run: /);
    await screen.findByText('The run is stopped.');
    await waitFor(() => expect(shownRuns()[0]).toEqual(['canceled', 'Answer to #dev in Slack: there is none, so nothing was sent.']));
    await click(/^Do not send it: /);
    await screen.findByText('The answer is not sent. The run stays as it was.');
    await waitFor(() => expect(shownRuns()[1]).toEqual(['finished', 'Answer to #dev in Slack: stopped, nothing was sent.']));
    expect(posts.map(({ body }) => [body.action, body.run])).toEqual([['cancel', 'mbrun_4'], ['cancel', 'mbrun_3']]);

    fireEvent.click(screen.getAllByRole('button', { name: /^Run again: / })[3]!);
    await screen.findByText('It runs once more.');
    expect(posts.at(-1)!.body).toMatchObject({ action: 'rerun', run: 'mbrun_1' });
    await waitFor(() => expect(shownRuns()).toHaveLength(5));
  });
});

describe('a rule', () => {
  it('is saved as a draft and switched on with the digest of what was shown', async () => {
    rules = [];
    show();
    expect(await screen.findByText(/^No rules yet\./)).toBeTruthy();
    await click('New rule');
    const form = await screen.findByRole('form', { name: 'New rule' });
    expect(document.activeElement).toBe(screen.getByLabelText('Bot'));
    type('Bot', 'mb_docs');
    type('Name', 'Report');
    type('Task', 'Write it.');
    type('When', 'daily');
    fireEvent.click(screen.getByLabelText('Write down and update items'));
    await click('Show what it would do');
    expect(within(await screen.findByRole('region', { name: 'What it would do' })).getByText('About 5 runs a week. An answer of this bot has cost $0.25 on average.')).toBeTruthy();
    fireEvent.submit(form);

    await screen.findByText('“Report” is saved as a draft. Read what it would do, then switch it on.');
    expect(posts[1]).toMatchObject({
      path: '/api/managed-bots/mb_docs/rules',
      body: { name: 'Report', task: 'Write it.', project: 'docs', precheck: null, actions: ['items'], destination: { kind: 'home' }, trigger: { kind: 'daily', time: '09:00', timeZone: expect.any(String) } },
    });
    expect(await screen.findByText('Waits for your yes')).toBeTruthy();
    await click('Confirm and switch on: Report');
    await screen.findByText('“Report” is on.');
    expect(posts[2]!.body).toMatchObject({ action: 'enable', version: 1, digest: 'digest-1' });
    await click('Pause: Report');
    await screen.findByText(/^“Report” is paused\./);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Run now: Report' })).toBeNull());
  });

  it('can only be switched on by the operator, from what is not old', async () => {
    rules = [rule('mbr_1', 'Report', { state: 'draft', proposedByBot: true })];
    mayConfirm = false;
    show();
    await open('Report');
    expect(screen.getByText('Waits for the operator')).toBeTruthy();
    expect(screen.getByText(/proposed by the bot/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Confirm/ })).toBeNull();
    mayConfirm = true;
    await poll();
    expect(await screen.findByRole('button', { name: 'Confirm and switch on: Report' })).toBeTruthy();
    down = true;
    await poll();
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Confirm/ })).toBeNull());
    down = false;
    await poll();
    refusal = { status: 409, body: { code: 'other-digest', error: 'This is not what you looked at.' } };
    await click('Confirm and switch on: Report');
    expect((await screen.findByText('This is not what you looked at.')).getAttribute('role')).toBe('alert');
  });

  it('starts for events of named people and answers in a thread, and an edit sends only what changed', async () => {
    show(undefined, '/bots?view=rules&rule=new');
    const form = await screen.findByRole('form', { name: 'New rule' });
    type('Bot', 'mb_ops');
    type('Name', 'Checks');
    type('Task', 'Look.');
    type('When', 'github');
    type('Who can start it', 'ada, grace');
    fireEvent.submit(form);
    expect((await screen.findByRole('alert')).textContent).toBe('Choose what starts it.');
    expect(posts).toEqual([]);
    fireEvent.click(screen.getByLabelText('checks fail'));
    type('Branches (optional)', 'feature/*');
    await screen.findByRole('option', { name: /^#dev in Slack · PAN-12 · used / });
    type('Where it answers', `room:slack:${ROOM.key}`);
    expect((screen.getByLabelText('Project') as HTMLSelectElement).value).toBe('docs');
    type('Only if', 'pull-request');
    type('Pull request', 'example/site#7');
    fireEvent.click(screen.getByLabelText('Some failed'));
    fireEvent.submit(form);
    await screen.findByText(/^“Checks” is saved as a draft\./);
    expect(posts[0]!.body).toMatchObject({
      trigger: { kind: 'event', source: 'github', events: ['check.failed'], actors: ['ada', 'grace'], branches: ['feature/*'] }, destination: { kind: 'room', door: 'slack', key: ROOM.key }, project: 'docs',
      precheck: { kind: 'pull-request', ref: 'example/site#7', states: ['open'], checks: ['red'] },
    });

    await click('Details of Morning report');
    await click('Edit: Morning report');
    const edit = await screen.findByRole('form', { name: 'Edit Morning report' });
    expect([screen.getByLabelText('When'), screen.getByLabelText('Time')].map((field) => (field as HTMLInputElement).value)).toEqual(['weekdays', '09:00']);
    type('Time', '10:30');
    fireEvent.submit(edit);
    await screen.findByText(/^“Morning report” is saved as a draft\./);
    expect(posts[1]!.body).toEqual({ action: 'edit', version: 3, trigger: { kind: 'weekdays', time: '10:30', timeZone: 'UTC' }, operationId: expect.any(String) });
  });

  it('starts for a mail of anybody or of named senders, and before a meeting (PAN-8197)', async () => {
    show(undefined, '/bots?view=rules&rule=new');
    const form = await screen.findByRole('form', { name: 'New rule' });
    type('Bot', 'mb_ops');
    type('Name', 'Mail');
    type('Task', 'Write a draft.');
    type('When', 'mail');
    expect(screen.getByText(/^This needs the access Read mail of Google\./)).toBeTruthy();
    type('Only mail from (optional)', 'ada@example.com, bo@example.com');
    fireEvent.submit(form);
    await screen.findByText(/^“Mail” is saved as a draft\./);
    expect(posts[0]!.body).toMatchObject({ trigger: { kind: 'event', source: 'mail', actors: ['ada@example.com', 'bo@example.com'] } });
    cleanup();

    show(undefined, '/bots?view=rules&rule=new');
    await screen.findByRole('form', { name: 'New rule' });
    type('Bot', 'mb_ops');
    type('Name', 'Briefing');
    type('Task', 'Prepare me.');
    type('When', 'calendar');
    fireEvent.submit(screen.getByRole('form', { name: 'New rule' }));
    await screen.findByText(/^“Briefing” is saved as a draft\./);
    expect(posts[1]!.body.trigger).toEqual({ kind: 'event', source: 'calendar' });
  });

  it('is removed after a question, and a failure to load says so', async () => {
    down = true;
    show();
    expect((await screen.findByRole('alert')).textContent).toContain(`Could not load the rules. ${UNREACHABLE}`);
    down = false;
    await click('Try again');
    await open('Morning report');
    await click('Remove: Morning report');
    await click('Remove the rule');
    await screen.findByText('“Morning report” is removed.');
    expect(await screen.findByText(/^No rules yet\./)).toBeTruthy();
  });
});

describe('the ways to the rules', () => {
  it('leads there from the Bots page and from the schedules of a conversation', async () => {
    rules = [rule('mbr_1', 'Report'), rule('mbr_2', 'Draft', { state: 'draft' })];
    show(<ManagedBotRulesEntry />, '/bots');
    expect(await screen.findByText('Give a bot work at a time, or when something happens. 1 on, 1 waiting to be switched on.')).toBeTruthy();
    await click('Show rules');
    expect(window.location.search).toBe('?view=rules');
    cleanup();
    const closed = vi.fn();
    show(<ConversationScheduleDialog conversationName="conv-1" onClose={closed} />, '/');
    await click('Rules for bots');
    await waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(window.location.pathname + window.location.search).toBe('/bots?view=rules');
  });
});
