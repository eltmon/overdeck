/** PAN-8193 WI-3: how a bot tidies its memory, on its page, against a small in-memory server. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotLimits, ManagedBotLookAround, ManagedBotTidy, ManagedBotTidyChange, ManagedBotUpkeepRun } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { ManagedBotUpkeepPage } from '../upkeep-page';

const AT = '2026-12-31T12:00:00.000Z';
const period = { from: AT, resetsAt: AT, limitUsd: null, settledUsd: 0, heldUsd: 0, unknownUsd: 0, unknownTurns: 0, leftUsd: null };
const LIMITS: ManagedBotLimits = { budget: null, revision: 0, day: period, month: period, running: 0, pause: null, usualUsd: null, recent: [], mayChange: true };
const LOOK: ManagedBotLookAround = { settings: null, revision: 0, next: [], blocked: null, maxUsd: 0.5, runs: [], steps: [], mayChange: true };
const TIDY: ManagedBotTidy = { settings: null, revision: 0, next: null, blocked: null, maxUsd: 0.5, runs: [], proposals: [], done: [] };
const change = (id: string, over: Partial<ManagedBotTidyChange> = {}): ManagedBotTidyChange => ({
  id, action: 'delete', projectKey: 'site', before: `Fact ${id}`, after: null, why: 'The same fact stands there twice.', sources: [{ kind: 'note', at: AT, text: 'The other one' }], state: 'open', isAutomatic: false, mayUndo: false, version: 1, at: AT, ...over,
});
const run = (id: string, over: Partial<ManagedBotUpkeepRun> = {}): ManagedBotUpkeepRun => ({ id, cause: 'schedule', state: 'done', code: null, reason: null, startedAt: AT, endedAt: AT, found: 2, made: 2, estimateUsd: 0.5, actualUsd: 0.02, ...over });

let tidy: ManagedBotTidy;
let mayChange: boolean;
let asked: string[];
let posts: { path: string; body: any }[];
let refusal: { status: number; body: object } | null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(String(input), 'http://localhost');
  asked.push(pathname);
  if (pathname === '/api/managed-bots') return json({ bots: [{ kind: 'managed', id: 'mb_ops', name: 'Ops' }], mayManage: true });
  if (pathname === '/api/managed-bots/mb_ops/limits') return json({ ...LIMITS, mayChange });
  if (pathname === '/api/managed-bots/mb_ops/look') return json({ ...LOOK, mayChange });
  if (init?.method !== 'POST') return pathname === '/api/managed-bots/mb_ops/tidy' ? json(tidy) : json({ error: 'There is nothing here.' }, 404);
  const body = JSON.parse(String(init.body));
  posts.push({ path: pathname, body });
  if (refusal) return json(refusal.body, refusal.status);
  if (body.action === 'save') tidy = { ...tidy, settings: body.settings, revision: tidy.revision + 1 };
  if (body.action === 'run') tidy = { ...tidy, runs: [run('now', { state: 'running', cause: 'manual', estimateUsd: null, actualUsd: null }), ...tidy.runs] };
  const id = pathname.split('/')[4]!;
  const proposal = tidy.proposals.find((entry) => entry.id === id);
  const state = body.decision === 'accept' ? 'accepted' : body.decision === 'undo' ? 'undone' : 'rejected';
  if (proposal) tidy = { ...tidy, proposals: tidy.proposals.filter((entry) => entry !== proposal), done: state === 'accepted' ? [{ ...proposal, state, mayUndo: true, version: 2 }, ...tidy.done] : tidy.done };
  if (body.decision === 'undo') tidy = { ...tidy, done: tidy.done.map((entry) => (entry.id === id ? { ...entry, state: 'undone', mayUndo: false, version: 3 } : entry)) };
  return json({ ...tidy, state, change: null, replayed: false });
}

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DialogProvider><ManagedBotUpkeepPage botId="mb_ops" /></DialogProvider></QueryClientProvider>,
);

beforeEach(() => {
  [tidy, mayChange, asked, posts, refusal] = [TIDY, true, [], [], null];
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('tidy.ac1', () => {
  it('shows a day without anything new as one that asked no model and cost nothing', async () => {
    tidy = { ...TIDY, settings: { mode: 'daily', timeZone: 'Europe/Berlin', removeDuplicates: false }, next: AT, runs: [
      run('2', { code: 'nothing-new', reason: 'There was nothing new, so no model was asked.', made: 0, estimateUsd: null, actualUsd: null }), run('1'),
    ] };
    show();
    const section = within(await screen.findByRole('region', { name: 'Tidy the memory' }));
    expect(section.getByText('Every day after 03:00, when there was something new (Europe/Berlin)')).toBeTruthy();
    const texts = [...screen.getByRole('region', { name: 'Tidy the memory' }).querySelectorAll('time')].map((time) => time.parentElement!.textContent!.replace(/^.*?M: /, ''));
    expect(texts).toEqual(['There was nothing new, so no model was asked.', '2 new changes. $0.02.']);
    expect(section.getByText('Nothing to decide.')).toBeTruthy();
  });

  it('shows the text before and after, saves it once it is accepted, and undoes it', async () => {
    tidy = { ...TIDY, proposals: [change('a'), change('b', { action: 'edit', projectKey: null, before: 'Key [secret hidden]', after: 'Ask first', sources: [{ kind: 'message', at: AT, text: null }] })] };
    show();
    const proposals = within(await screen.findByRole('list', { name: 'Proposals' }));
    const [first, second] = proposals.getAllByTestId('bot-tidy-change');
    expect(first!.textContent).toContain('Remove · Fact for site');
    expect([first!.querySelector('del')!.textContent, first!.querySelector('ins')]).toEqual(['Fact a', null]);
    expect(second!.textContent).toContain('Other text · Private to you');
    expect([second!.querySelector('del')!.textContent, second!.querySelector('ins')!.textContent]).toEqual(['Key [secret hidden]', 'Ask first']);
    expect(second!.textContent).toContain('not there any more');

    fireEvent.click(within(first!).getByRole('button', { name: 'Accept: Remove, Fact a' }));
    await screen.findByText('Saved. You can undo it below.');
    screen.getByRole('button', { name: 'Reject: Other text, Key [secret hidden]' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Reject: Other text, Key [secret hidden]' }));
    await screen.findByText('Nothing to decide.');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Tidy the memory' })));
    fireEvent.click(within(screen.getByRole('list', { name: 'Done' })).getByRole('button', { name: 'Undo: Remove, Fact a' }));
    await screen.findByText('The change is undone.');
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Undo/ })).toBeNull());
    expect(posts.map(({ path, body }) => [path, body.decision, body.version])).toEqual([
      ['/api/managed-bots/tidy-changes/a/decide', 'accept', 1], ['/api/managed-bots/tidy-changes/b/decide', 'reject', 1], ['/api/managed-bots/tidy-changes/a/decide', 'undo', 2],
    ]);
  });

  it('is off until somebody sets it up, and asks about duplicates unless that is allowed', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Set up when it tidies' }));
    const form = screen.getByRole('form', { name: 'Tidy the memory' });
    expect(document.activeElement).toBe(within(form).getByLabelText('When'));
    expect(form.textContent).toContain('at most $0.50 for each project and for your private notes');
    const box = within(form).getByLabelText<HTMLInputElement>(/without asking me/);
    expect(box.checked).toBe(false);
    expect(posts).toEqual([]);
    fireEvent.change(within(form).getByLabelText('When'), { target: { value: 'weekly' } });
    fireEvent.change(within(form).getByLabelText('Time zone'), { target: { value: 'Europe/Berlin' } });
    fireEvent.click(box);
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    expect(posts).toMatchObject([{ body: { action: 'save', revision: 0, settings: { mode: 'weekly', timeZone: 'Europe/Berlin', removeDuplicates: true } } }]);
    await screen.findByText('Every Monday after 03:00, when there was something new (Europe/Berlin)');
  });
});

describe('tidy.ac2', () => {
  it('says that a note was changed meanwhile, and offers no undo for a note that went on', async () => {
    tidy = { ...TIDY, proposals: [change('a')], done: [change('c', { state: 'accepted', isAutomatic: true })] };
    refusal = { status: 409, body: { code: 'outdated', error: 'The note was changed since the bot read it, so nothing was saved.' } };
    show();
    const done = within(await screen.findByRole('list', { name: 'Done' }));
    expect(done.queryByRole('button')).toBeNull();
    expect(done.getByText(/Done without asking, as you allowed\. The note was changed after that, so there is no undo here\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Accept: Remove, Fact a' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The note was changed since the bot read it, so nothing was saved.');
  });

  it('keeps what stands in the form when the settings were changed meanwhile', async () => {
    tidy = { ...TIDY, settings: { mode: 'daily', timeZone: 'UTC', removeDuplicates: false }, revision: 3 };
    refusal = { status: 409, body: { code: 'stale-revision', error: 'Old.', revision: 4 } };
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Change when it tidies' }));
    const form = within(screen.getByRole('form', { name: 'Tidy the memory' }));
    fireEvent.change(form.getByLabelText('When'), { target: { value: 'off' } });
    fireEvent.click(form.getByRole('button', { name: 'Save' }));
    await form.findByRole('alert');
    refusal = null;
    fireEvent.click(form.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    expect(posts.map(({ body }) => [body.revision, body.settings.mode])).toEqual([[3, 'off'], [4, 'off']]);
  });

  it('tidies now once, and is not loaded for somebody who may not decide', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Tidy now: the memory' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Tidy now: the memory' }).getAttribute('aria-disabled')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: 'Tidy now: the memory' }));
    expect(posts).toHaveLength(1);
    cleanup();

    [mayChange, asked] = [false, []];
    show();
    await screen.findByRole('region', { name: 'Look around' });
    expect(screen.queryByRole('region', { name: 'Tidy the memory' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(asked).not.toContain('/api/managed-bots/mb_ops/tidy');
  });
});
