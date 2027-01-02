/** PAN-8193 WI-2: what a bot suggests, and when it looks around, on its page, against a small in-memory server. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotLimits, ManagedBotLookAround, ManagedBotNextStep, ManagedBotUpkeepRun } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { ManagedBotUpkeepPage } from '../upkeep-page';

const AT = '2026-12-31T12:00:00.000Z';
const period = { from: AT, resetsAt: AT, limitUsd: null, settledUsd: 0, heldUsd: 0, unknownUsd: 0, unknownTurns: 0, leftUsd: null };
const LIMITS: ManagedBotLimits = { budget: null, revision: 0, day: period, month: period, running: 0, pause: null, usualUsd: null, recent: [], mayChange: true };
const step = (id: string, over: Partial<ManagedBotNextStep> = {}): ManagedBotNextStep => ({
  id, source: 'checks', projectKey: 'site', title: `example/site#${id} Change`, evidence: 'Failed: test at commit 9999999.', why: 'It blocks a release.', url: `https://github.com/example/site/pull/${id}`, state: 'open', version: 1, foundAt: AT, ...over,
});
const run = (id: string, over: Partial<ManagedBotUpkeepRun> = {}): ManagedBotUpkeepRun => ({ id, cause: 'schedule', state: 'done', code: null, reason: null, startedAt: AT, endedAt: AT, found: 1, made: 1, estimateUsd: 0.5, actualUsd: 0.03, ...over });
const LOOK: ManagedBotLookAround = { settings: null, revision: 0, next: [], blocked: null, maxUsd: 0.5, runs: [], steps: [], mayChange: true };

let look: ManagedBotLookAround;
let posts: { path: string; body: any }[];
let refusal: { status: number; body: object } | null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(String(input), 'http://localhost');
  if (pathname === '/api/managed-bots') return json({ bots: [{ kind: 'managed', id: 'mb_ops', name: 'Ops' }], mayManage: true });
  if (pathname === '/api/managed-bots/mb_ops/limits') return json(LIMITS);
  if (pathname === '/api/managed-bots/mb_ops/tidy') return json({ settings: null, revision: 0, next: null, blocked: null, maxUsd: 0.5, runs: [], proposals: [], done: [] });
  if (init?.method !== 'POST') return pathname === '/api/managed-bots/mb_ops/look' ? json(look) : json({ error: 'There is nothing here.' }, 404);
  const body = JSON.parse(String(init.body));
  if (body.action === 'preview') return json(body.settings.times.length === 0 ? { error: 'times must be 1 to 12 times of the day', code: 'invalid-settings' } : { preview: { next: [{ at: AT, local: `Fri, Jan 1, 2027, ${body.settings.times[0]} GMT+1` }], scansPerWeek: body.settings.times.length * 5, maxUsd: 0.5 } }, body.settings.times.length === 0 ? 400 : 200);
  posts.push({ path: pathname, body });
  if (refusal) return json(refusal.body, refusal.status);
  if (body.action === 'save') look = { ...look, settings: body.settings, revision: look.revision + 1 };
  if (body.action === 'scan') look = { ...look, runs: [run('now', { state: 'running', cause: 'manual', estimateUsd: null, actualUsd: null }), ...look.runs] };
  if (body.decision) look = { ...look, steps: look.steps.filter(({ id }) => !pathname.includes(`/${id}/`)) };
  return json({ ...look, step: step('x'), replayed: false });
}

const show = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DialogProvider><ManagedBotUpkeepPage botId="mb_ops" /></DialogProvider></QueryClientProvider>,
);

beforeEach(() => {
  [look, posts, refusal] = [LOOK, [], null];
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a bot that looks around', () => {
  it('is off until somebody saw the times and the cost and switched it on', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Set up when it looks around' }));
    const form = screen.getByRole('form', { name: 'Look around' });
    expect(document.activeElement).toBe(within(form).getByLabelText('When'));
    await waitFor(() => expect(within(form).getByTestId('bot-look-preview').textContent).toContain('This costs money by itself: 20 times a week, each at most $0.50. When nothing is new, it costs nothing.'));
    expect(screen.getByText('Off. It looks around only when you ask.')).toBeTruthy();
    expect(posts).toEqual([]);

    fireEvent.change(within(form).getByLabelText('When'), { target: { value: 'own' } });
    fireEvent.change(within(form).getByLabelText(/^Times/), { target: { value: '' } });
    await waitFor(() => expect(within(form).getByTestId('bot-look-preview').textContent).toBe('times must be 1 to 12 times of the day'));
    fireEvent.change(within(form).getByLabelText(/^Times/), { target: { value: '09:15, 13:30' } });
    await waitFor(() => expect(within(form).getByTestId('bot-look-preview').textContent).toContain('09:15 GMT+1'));
    fireEvent.change(within(form).getByLabelText('Time zone'), { target: { value: 'Europe/Berlin' } });
    fireEvent.click(within(form).getByLabelText('Work nobody touched for a week'));
    fireEvent.click(within(form).getByRole('button', { name: 'Switch on' }));
    await screen.findByText('Saved. The bot looks around at these times.');
    expect(posts).toMatchObject([{ body: {
      action: 'save', revision: 0, settings: { enabled: true, days: 'weekdays', times: ['09:15', '13:30'], timeZone: 'Europe/Berlin', quiet: { from: '21:00', until: '07:00' }, sources: ['requests', 'reviews', 'checks'] },
    } }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off looking around' }));
    await screen.findByText('It does not look around by itself any more.');
    expect(posts[1]).toMatchObject({ body: { action: 'save', revision: 1, settings: { enabled: false } } });
  });

  it('shows each suggestion with its source, and takes it away once it is decided', async () => {
    look = { ...LOOK, steps: [step('9'), step('10', { source: 'stale', title: 'SITE-7 Old', url: '/issues/SITE-7', why: null }), step('11', { title: 'Bad link', url: 'javascript:alert(1)' })] };
    show();
    const list = within(await screen.findByRole('list', { name: 'Suggestions' }));
    expect(list.getByRole('link', { name: 'Look at it: example/site#9 Change' }).getAttribute('href')).toBe('https://github.com/example/site/pull/9');
    expect(list.getByRole('link', { name: /SITE-7/ }).getAttribute('href')).toBe('/issues/SITE-7');
    expect(list.getAllByRole('link')).toHaveLength(2);
    expect(list.getAllByText(/^Failed checks · site · Failed: test at commit 9999999\./)).toHaveLength(2);

    fireEvent.click(list.getByRole('button', { name: 'Start: example/site#9 Change' }));
    await screen.findByText('The bot has it. Its answer comes in a chat of its own.');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss: SITE-7 Old' }));
    await screen.findByText('It stays away until something changes there.');
    fireEvent.click(screen.getByRole('button', { name: 'Ask again tomorrow: Bad link' }));
    await screen.findByText('No suggestions now.');
    expect(posts.map(({ path, body }) => [path.split('/')[4], body.decision, body.version])).toEqual([['9', 'start', 1], ['10', 'dismiss', 1], ['11', 'snooze', 1]]);
    expect(Date.parse(posts[2]!.body.until)).toBeGreaterThan(Date.now());
  });

  it('says why a time was skipped, and keeps a cost nobody knows apart from no cost', async () => {
    look = {
      ...LOOK, blocked: { code: 'bot-paused', reason: 'The bot is paused.' },
      runs: [
        run('1', { state: 'skipped', code: 'bot-paused', reason: 'The bot is paused.', estimateUsd: null, actualUsd: null }), run('2', { code: 'nothing-new', reason: 'There was nothing new, so no model was asked.', made: 0, estimateUsd: null, actualUsd: null }),
        run('3', { made: 2 }), run('4', { state: 'failed', code: 'model-failed', reason: 'The model gave no answer that could be used. Nothing was changed.', actualUsd: null }),
      ],
    };
    show();
    expect((await screen.findByTestId('bot-look-blocked')).textContent).toBe('It would be skipped now. The bot is paused.');
    const texts = [...document.querySelectorAll('time')].map((time) => time.parentElement!.textContent!.replace(/^.*?M: /, ''));
    expect(texts).toEqual(['Skipped. The bot is paused.', 'There was nothing new, so no model was asked.', '2 new suggestions. $0.03.', 'Failed. The model gave no answer that could be used. Nothing was changed. Cost not known.']);
  });

  it('looks now once, and says a refusal', async () => {
    show();
    refusal = { status: 409, body: { code: 'already-running', error: 'The bot looks around now. Wait until it is done.' } };
    fireEvent.click(await screen.findByRole('button', { name: 'Look now: look around' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The bot looks around now. Wait until it is done.');
    refusal = null;
    fireEvent.click(screen.getByRole('button', { name: 'Look now: look around' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Look now: look around' }).getAttribute('aria-disabled')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: 'Look now: look around' }));
    expect(posts).toHaveLength(2);
  });

  it('gives somebody who may only read no buttons', async () => {
    look = { ...LOOK, mayChange: false, steps: [step('9')] };
    show();
    const list = within(await screen.findByRole('list', { name: 'Suggestions' }));
    expect(list.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Look now: look around' })).toBeNull();
  });
});
