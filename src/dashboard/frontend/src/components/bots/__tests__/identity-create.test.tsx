/** PAN-8186 WI-3: create and manage a bot, against a small in-memory `/api/managed-bots`. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedBotEntry, ManagedBotInput } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));
vi.mock('../../../lib/firstVisitSession', () => ({ firstVisitSession: vi.fn(async () => undefined) }));

import { DialogProvider } from '../../DialogProvider';
import { CreateManagedBotIdentity } from '../identity-create';
import { UNREACHABLE } from '../managedBotsApi';

const CONNECTED = { kind: 'connected' as const, id: 'odc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'Grok Bot', product: null, level: 'message', lastUsedAt: null };

function entry(overrides: Partial<ManagedBotEntry> = {}): ManagedBotEntry {
  const id = overrides.id ?? `mb_${'0'.repeat(32)}`;
  return {
    kind: 'managed', id, qualifiedId: `env-desk/${id}`, ownerId: 'operator:env-desk', hostId: 'env-desk', hostLabel: 'Desk', handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: [], skills: [], status: 'active', revision: 1,
    createdAt: '2026-12-30T12:00:00.000Z', updatedAt: '2026-12-30T12:00:00.000Z', pausedAt: null, archivedAt: null, availability: 'available', inFlight: 0, ...overrides,
  };
}

let bots: ManagedBotEntry[];
let mayManage: boolean;
let writes: Array<{ method: string; path: string; body: Record<string, unknown> }>;
/** Answers a write before the fake server does. */
let intercept: ((path: string) => Response | Error | null) | null;
let directoryDown: boolean;
let refusePreview: ((bot: ManagedBotInput) => object | null) | null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const hostOf = (id?: string) => id === 'env-laptop' ? { id, label: 'Laptop', local: false } : { id: 'env-desk', label: 'Desk', local: true };
const handleOf = (bot: ManagedBotInput) => bot.handle ?? bot.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
/** Like the server, the default harness follows the model's provider. */
const runtimeOf = (bot: ManagedBotInput) => ({ harness: bot.harness ?? (bot.model?.startsWith('gpt') ? 'codex' as const : 'claude-code' as const), model: bot.model ?? 'claude-sonnet-5-6', effort: bot.effort ?? 'high' as const });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = String(input);
  const method = init?.method ?? 'GET';
  if (path === '/api/managed-bots' && method === 'GET') {
    if (directoryDown) throw new TypeError('Failed to fetch');
    return json({ bots: [...bots, CONNECTED], mayManage });
  }
  if (path === '/api/machines') return json({ self: { environmentId: 'env-desk', label: 'Desk' }, links: [{ id: 'l1', environmentId: 'env-laptop', label: 'Laptop', state: 'offline' }], inbound: [] });
  if (path === '/api/fleet/projects') return json({ combine: true, projects: [{ gitOrigin: null, name: 'overdeck', local: { key: 'overdeck' }, machines: [] }] });
  if (path === '/api/settings/available-models') return json({
    anthropic: [{ id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', costPer1MTokens: 6 }],
    openai: [{ id: 'gpt-5.5', name: 'GPT-5.5', costPer1MTokens: 10 }],
  });
  if (path === '/api/managed-bots/preview') {
    const { bot } = JSON.parse(String(init?.body)) as { bot: ManagedBotInput };
    const refused = refusePreview?.(bot);
    if (refused) return json(refused, 400);
    return json({ preview: { host: hostOf(bot.hostId), handle: handleOf(bot), runtime: runtimeOf(bot), projects: bot.projects, skills: bot.skills } });
  }
  if (method === 'GET') return json({ error: `no route ${path}` }, 404);
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  writes.push({ method, path, body });
  const early = intercept?.(path);
  if (early instanceof Error) throw early;
  if (early) return early;
  if (path === '/api/managed-bots') {
    const bot = body['bot'] as ManagedBotInput;
    if (bots.some((other) => other.handle === handleOf(bot))) return json({ code: 'handle-taken', field: 'handle', error: 'another bot on this computer has this handle' }, 409);
    const host = hostOf(bot.hostId);
    const saved = entry({ ...bot, id: `mb_${String(bots.length + 1).padStart(32, '0')}`, handle: handleOf(bot), hostId: host.id, hostLabel: host.label, runtime: runtimeOf(bot) });
    bots.push(saved);
    return json({ bot: saved, replayed: false }, 201);
  }
  const id = path.split('/')[3]!;
  const bot = bots.find((candidate) => candidate.id === id)!;
  if (bot.revision !== body['revision']) return json({ code: 'stale-revision', error: 'the bot changed since you loaded it; load it again', revision: bot.revision }, 409);
  const status = { pause: 'paused', resume: 'active', archive: 'archived', restore: 'active' } as const;
  // Like the server, a runtime field the edit does not name stays.
  const { harness, model, effort, ...fields } = (body['changes'] ?? {}) as ManagedBotInput;
  const runtime = { harness: harness ?? bot.runtime.harness, model: model ?? bot.runtime.model, effort: effort ?? bot.runtime.effort };
  const changed = { ...bot, ...fields, runtime, revision: bot.revision + 1, ...(body['action'] ? { status: status[body['action'] as keyof typeof status] } : {}) };
  bots = bots.map((candidate) => candidate.id === id ? changed : candidate);
  return json({ bot: changed, replayed: false });
}

const onConnect = vi.fn();
function renderBots() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider><CreateManagedBotIdentity onConnect={onConnect} /></DialogProvider></QueryClientProvider>);
}
const rows = () => screen.queryAllByTestId('managed-bot-row');
async function openCreate() {
  const create = screen.getByRole('button', { name: 'Create a bot' });
  await waitFor(() => expect(create).toBeEnabled());
  fireEvent.click(create);
  const form = await screen.findByRole('form', { name: 'Create a bot' });
  await waitFor(() => expect(within(form).getByRole('button', { name: 'Create bot' })).toBeEnabled());
  return form;
}

beforeEach(() => {
  bots = [];
  mayManage = true;
  writes = [];
  intercept = null;
  directoryDown = false;
  refusePreview = null;
  onConnect.mockClear();
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('create.ac1', () => {
  it('shows both ways to get a bot, and an empty list that says what to do', async () => {
    renderBots();
    expect(await screen.findByText('No bots yet. Create one to give it a name, a purpose and a computer.')).toBeInTheDocument();
    expect(rows()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a bot' }));
    expect(onConnect).toHaveBeenCalledOnce();
  });

  it.each(['the Cancel button', 'Escape'])('leaves the directory unchanged after %s', async (way) => {
    renderBots();
    const form = await openCreate();
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Ops' } });
    if (way === 'Escape') fireEvent.keyDown(within(form).getByLabelText('Name'), { key: 'Escape' });
    else fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Your bots' })).toHaveFocus();
    expect(writes).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it('shows the resolved runtime before the save, then the host and runtime, also after a reload', async () => {
    renderBots();
    const form = await openCreate();
    expect(within(form).getByLabelText('Name')).toHaveFocus();
    const preview = within(form).getByTestId('managed-bot-preview');
    await waitFor(() => expect(preview).toHaveTextContent('ComputerDesk (this computer)HarnessClaude CodeModelclaude-sonnet-5-6EfforthighProjectsNone'));
    expect(preview).toHaveTextContent('It cannot approve anything; approvals stay with you.');

    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Release Echo' } });
    await screen.findByRole('option', { name: 'Laptop (offline)' });
    fireEvent.change(within(form).getByLabelText('Computer'), { target: { value: 'env-laptop' } });
    expect(within(form).getByText('Laptop is offline. You can save the bot now; it can work when that computer is back.')).toBeInTheDocument();
    fireEvent.change(within(form).getByLabelText('Effort'), { target: { value: 'low' } });
    await waitFor(() => expect(preview).toHaveTextContent(/ComputerLaptop.*Effortlow/));
    fireEvent.click(within(form).getByRole('button', { name: 'Create bot' }));

    expect(await screen.findByText('Release Echo is saved on Laptop.')).toBeInTheDocument();
    const shown = /Release Echo@release-echo.*Laptop · Claude Code · claude-sonnet-5-6 · low · no projects/;
    await waitFor(() => expect(rows()[0]).toHaveTextContent(shown));
    expect(writes).toHaveLength(1);
    // The runtime is sent as the preview showed it, defaults included.
    expect(writes[0]!.body['bot']).toEqual({ hostId: 'env-laptop', name: 'Release Echo', purpose: '', avatar: 'bot', harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'low', projects: [], skills: [] });

    cleanup();
    renderBots();
    expect(await screen.findByTestId('managed-bot-row')).toHaveTextContent(shown);
  });

  it('retries an unanswered save with the same operation id', async () => {
    renderBots();
    const form = await openCreate();
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Ops' } });
    intercept = () => new TypeError('Failed to fetch');
    fireEvent.click(within(form).getByRole('button', { name: 'Create bot' }));
    expect(await within(form).findByText(UNREACHABLE)).toBeInTheDocument();
    intercept = null;
    fireEvent.click(within(form).getByRole('button', { name: 'Create bot' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(writes[1]!.body['operationId']).toBe(writes[0]!.body['operationId']);
  });
});

describe('create.ac2', () => {
  it('marks the field an invalid choice is about, focuses it and keeps the input', async () => {
    bots = [entry()];
    renderBots();
    const form = await openCreate();
    const name = within(form).getByLabelText('Name');
    fireEvent.click(within(form).getByRole('button', { name: 'Create bot' }));
    expect(await within(form).findByText('Give the bot a name.')).toBeInTheDocument();
    expect(name).toBeInvalid();
    expect(name).toHaveFocus();
    expect(writes).toEqual([]);

    fireEvent.change(name, { target: { value: 'Ops' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create bot' }));
    const handle = within(form).getByLabelText('Handle');
    await waitFor(() => expect(handle).toHaveAccessibleDescription('another bot on this computer has this handle'));
    // The focus moves in an effect, just after the error text is on the page.
    await waitFor(() => expect(handle).toHaveFocus());
    expect(name).toHaveValue('Ops');
    expect(rows()).toHaveLength(1);
  });

  it('pauses, archives and restores from the keyboard and never writes to a connected bot', async () => {
    bots = [entry({ inFlight: 2 })];
    renderBots();
    const pause = await screen.findByRole('button', { name: 'Pause Ops' });
    pause.focus();
    fireEvent.click(pause);
    expect(await screen.findByText('Ops is paused. 2 tasks in flight, handed to it before the pause.')).toBeInTheDocument();
    // The same button, so the keyboard keeps its place.
    expect(screen.getByRole('button', { name: 'Resume Ops' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Archive Ops' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Archive Ops?' });
    expect(dialog).toHaveTextContent('It still has 2 tasks in flight. Overdeck keeps its profile, its handle and its task history, and you can restore it. Your connected bots do not change.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(writes).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Archive Ops' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Archive' }));
    const show = await screen.findByRole('button', { name: 'Show archived (1)' });
    expect(rows()).toEqual([]);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Your bots' })).toHaveFocus());
    fireEvent.click(show);
    fireEvent.click(screen.getByRole('button', { name: 'Restore Ops' }));
    expect(await screen.findByText('Ops is restored.')).toBeInTheDocument();
    await waitFor(() => expect(rows()[0]).toHaveAttribute('data-status', 'active'));
    expect(writes.map(({ path, body }) => [path, body['action']])).toEqual(['pause', 'archive', 'restore'].map((action) => [`/api/managed-bots/${bots[0]!.id}/state`, action]));
  });

  it('renames with only the change, and offers the current values after an edit elsewhere', async () => {
    bots = [entry()];
    renderBots();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Ops' }));
    const form = await screen.findByRole('form', { name: 'Edit Ops' });
    expect(within(form).getByLabelText('Computer')).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Night shift' } });
    bots = [entry({ purpose: 'Watch the queue', revision: 2 })];
    fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
    fireEvent.click(await within(form).findByRole('button', { name: 'Load current values' }));
    await waitFor(() => expect(screen.getByLabelText('Purpose')).toHaveValue('Watch the queue'));

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Night shift' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(rows()[0]).toHaveTextContent('Night shift@ops'));
    expect(writes.at(-1)!.body).toMatchObject({ changes: { name: 'Night shift' }, revision: 2 });
  });

  it('saves the harness it shows when an edit changes only the model to another provider', async () => {
    bots = [entry()];
    renderBots();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Ops' }));
    const form = await screen.findByRole('form', { name: 'Edit Ops' });
    const preview = within(form).getByTestId('managed-bot-preview');
    const save = within(form).getByRole('button', { name: 'Save changes' });
    expect(preview).toHaveTextContent('HarnessClaude CodeModelclaude-sonnet-5-6');
    fireEvent.click(within(form).getByRole('button', { name: /^Model / }));
    fireEvent.click(within(form).getAllByRole('button', { name: /^GPT-/ })[0]!);
    // Until the preview fits the new model there is nothing to agree to.
    expect(preview).toHaveTextContent('Checking…');
    expect(save).toBeDisabled();
    await waitFor(() => expect(preview).toHaveTextContent(/HarnessCodex.*Modelgpt-/));
    expect(within(form).getByRole('button', { name: /^Harness Codex/ })).toBeInTheDocument();
    expect(within(form).getByRole('group', { name: 'Harness' })).toHaveAccessibleDescription('For now only Claude Code can answer in chats. This bot can be saved, but it does not answer yet.');
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());

    const { changes } = writes[0]!.body as { changes: { model: string } };
    expect(changes).toEqual({ model: expect.stringMatching(/^gpt-/), harness: 'codex' });
    expect(preview).toHaveTextContent(`Model${changes.model}`);
    expect(bots[0]!.runtime).toEqual({ harness: 'codex', model: changes.model, effort: 'high' });
    await waitFor(() => expect(rows()[0]).toHaveTextContent(`Codex · ${changes.model}`));
  });

  it('focuses the picker a refused runtime is about, and lets the person choose another harness', async () => {
    refusePreview = (bot) => bot.harness === 'codex' ? null : { code: 'invalid-field', field: 'harness', error: 'sign in to Claude Code first' };
    renderBots();
    const form = await openCreate();
    const harness = within(form).getByRole('group', { name: 'Harness' });
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Ops' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create bot' }));
    await waitFor(() => expect(within(harness).getByRole('button')).toHaveFocus());
    expect(harness).toHaveAccessibleDescription('sign in to Claude Code first');
    expect(writes).toEqual([]);

    fireEvent.click(within(harness).getByRole('button'));
    fireEvent.click(within(harness).getByRole('button', { name: /^Codex/ }));
    await waitFor(() => expect(within(form).getByTestId('managed-bot-preview')).toHaveTextContent('HarnessCodex'));
    fireEvent.click(within(form).getByRole('button', { name: 'Create bot' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(bots[0]!.runtime.harness).toBe('codex');
  });

  it('says when Overdeck does not answer, and when a computer is away', async () => {
    bots = [entry({ hostLabel: 'Laptop', availability: 'unavailable' }), entry({ id: `mb_${'1'.repeat(32)}`, name: 'Docs', handle: 'docs', availability: 'not-linked' })];
    directoryDown = true;
    renderBots();
    expect(await screen.findByRole('alert')).toHaveTextContent(`Could not load your bots. ${UNREACHABLE}`);
    expect(screen.getByRole('button', { name: 'Create a bot' })).toBeDisabled();
    directoryDown = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows()[0]).toHaveTextContent('Laptop (offline)');
    expect(rows()[1]).toHaveTextContent('Desk (no longer linked)');
  });

  it('gives a viewer who may not manage bots the list, and only the way to their own notes', async () => {
    bots = [entry()];
    mayManage = false;
    renderBots();
    const row = await screen.findByTestId('managed-bot-row');
    expect(within(row).queryAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Memory and tools of Ops']);
    expect(screen.queryByRole('button', { name: 'Create a bot' })).toBeNull();
  });
});
