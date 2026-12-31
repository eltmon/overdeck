/** PAN-8220 (WI-2): the people of a new channel or space are allowed in the dialog that its notice opens. */
import type { ChatPlaceNoticeRow } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAddPeopleStore } from '../Settings/anywhere/addPeopleLink';
import { CHAT_PLACES_QUERY_KEY, INTEGRATIONS_QUERY_KEY, type IntegrationsResponse } from '../Settings/anywhere/integrationsApi';
import { ChatPlaceDialog } from '../ChatPlaceDialog';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
const openSection = vi.hoisted(() => vi.fn());
vi.mock('../../lib/settingsSection', async (importOriginal) => ({ ...(await importOriginal<object>()), openSettingsSection: openSection }));
vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const NOTICE: ChatPlaceNoticeRow = { provider: 'slack', workspaceId: 'T1', place: 'C1', label: '#team', offeredAt: '2026-12-30T10:00:00.000Z' };
const TARGET = { provider: 'slack', workspaceId: 'T1', place: 'C1' };
const person = (id: string, name: string, displayName = name) => ({ id, name, displayName });
const ME = person('U0', 'Ada');
const BO = person('U1', 'Bo', 'bo.d');
const CY = person('U2', 'Cy');

interface Reply { status?: number; body: unknown }
let allowlist: Array<{ id: string; name: string }>;
let here: { thisMachine: boolean; label: string | null };
let replies: { installs?: Reply; members: Reply; allow?: Reply; done: Reply };
let client: QueryClient;
let onClose: ReturnType<typeof vi.fn<() => void>>;

const installs = () => [{
  provider: 'slack', workspaceId: 'T1', workspaceName: 'Team', environmentId: 'env', status: 'active', installedAt: 0, installer: { id: ME.id, name: ME.name }, allowlist, target: here,
}];
const people = (...members: Array<ReturnType<typeof person>>): Reply => ({ body: { members, truncated: false } });

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const send = ({ status = 200, body }: Reply) => Response.json(body, { status });
  if (url === '/api/anywhere/integrations') return send(replies.installs ?? { body: { installs: installs(), installsError: null } });
  if (url === '/api/anywhere/integrations/slack/T1/members?place=C1') return send(replies.members);
  if (url === '/api/anywhere/chat-places/done') return send(replies.done);
  if (url === '/api/anywhere/integrations/slack/T1/allowlist') {
    if (replies.allow) return send(replies.allow);
    allowlist = [...allowlist, ...(JSON.parse(String(init!.body)) as { add: typeof allowlist }).add];
    return send({ body: { installs: installs() } });
  }
  throw new Error(`unexpected ${url}`);
});
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [String(url).split('/').pop(), JSON.parse(String(init!.body)) as unknown]);
const reads = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part)).length;

async function show(notice: Partial<ChatPlaceNoticeRow> = {}): Promise<HTMLElement> {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.spyOn(client, 'invalidateQueries');
  render(<QueryClientProvider client={client}><ChatPlaceDialog notice={{ ...NOTICE, ...notice }} onClose={onClose} /></QueryClientProvider>);
  await waitFor(() => expect(screen.queryByText('Loading people…')).toBeNull());
  return screen.getByRole('dialog');
}
const button = (name: string) => screen.getByRole('button', { name });
const box = (name: RegExp) => screen.getByRole('checkbox', { name });

beforeEach(() => {
  allowlist = [];
  here = { thisMachine: true, label: 'desk' };
  replies = { members: people(ME, BO, CY), done: { body: { ok: true } } };
  onClose = vi.fn<() => void>();
  fetchMock.mockClear();
  openSection.mockClear();
  useAddPeopleStore.setState({ target: null });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('ChatPlaceDialog', () => {
  it('names the place, checks nobody, and allows exactly the checked person in one request', async () => {
    const dialog = await show();
    expect(dialog).toHaveAccessibleName('People to allow in “#team”');
    expect(dialog).toHaveTextContent('Overdeck is now in the Slack channel “#team”.');
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    for (const each of screen.getAllByRole('checkbox')) expect(each).not.toBeChecked();
    expect(dialog).toHaveTextContent('1 person is allowed already.');
    expect(button('Add people')).toBeDisabled();

    fireEvent.click(box(/^Bo/));
    fireEvent.click(button('Add people'));
    expect(await screen.findByText('Bo can use Overdeck there now.')).toBeInTheDocument();
    expect(within(dialog).getByTestId('how-to-ask')).toBeInTheDocument();
    await waitFor(() => expect(posts()).toEqual([['allowlist', { add: [{ id: 'U1', name: 'Bo' }], remove: [] }], ['done', TARGET]]));
    await waitFor(() => expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: CHAT_PLACES_QUERY_KEY }));
    expect(client.getQueryData<IntegrationsResponse>(INTEGRATIONS_QUERY_KEY)!.installs![0]!.allowlist).toEqual([{ id: 'U1', name: 'Bo' }]);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(button('Done'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('allows several people at once, and a second click takes a check back', async () => {
    replies.members = people(ME, BO, CY, person('U3', 'Di'), person('U4', 'Ed'));
    await show();
    for (const name of [/^Bo/, /^Cy/, /^Di/, /^Ed/, /^Ed/]) fireEvent.click(box(name));
    fireEvent.click(button('Add people'));
    expect(await screen.findByText('Bo, Cy and Di can use Overdeck there now.')).toBeInTheDocument();
    expect(posts()[0]).toEqual(['allowlist', { add: [BO, CY, person('U3', 'Di')].map(({ id, name }) => ({ id, name })), remove: [] }]);
  });

  it('shows the filter above ten people, and a filter never unchecks anybody', async () => {
    const many = Array.from({ length: 11 }, (_, index) => person(`P${index}`, `Person ${String.fromCharCode(65 + index)}`));
    replies.members = people(...many.slice(0, 10));
    await show();
    expect(screen.queryByRole('textbox', { name: 'Filter people' })).toBeNull();
    cleanup();

    replies.members = people(...many);
    await show();
    fireEvent.click(box(/Person A/));
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter people' }), { target: { value: 'person b' } });
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(box(/Person B/));
    fireEvent.click(button('Add people'));
    expect(await screen.findByText('Person A and Person B can use Overdeck there now.')).toBeInTheDocument();
  });

  it('counts who is allowed already, and says when the list was cut off', async () => {
    allowlist = [{ id: CY.id, name: CY.name }];
    replies.members = { body: { members: [ME, BO, CY], truncated: true } };
    const dialog = await show();
    expect(dialog).toHaveTextContent('2 people are allowed already.');
    expect(dialog).toHaveTextContent('Showing only some of the people.');
  });

  it('does not say that everybody is allowed when the list was cut off', async () => {
    replies.members = { body: { members: [ME], truncated: true } };
    const dialog = await show();
    expect(dialog).not.toHaveTextContent('Everybody there is allowed already.');
    expect(button('Add people')).toBeDisabled();
  });

  it('Not now ends the notice and closes; when that fails it says why and stays', async () => {
    replies.done = { status: 403, body: { error: 'only this machine' } };
    await show();
    fireEvent.click(button('Not now'));
    expect(await screen.findByRole('alert')).toHaveTextContent('only this machine');
    expect(onClose).not.toHaveBeenCalled();
    replies.done = { body: { ok: true } };
    fireEvent.click(button('Not now'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(posts()).toEqual([['done', TARGET], ['done', TARGET]]);
  });

  it('the X and Escape close the dialog and end nothing', async () => {
    const dialog = await show();
    fireEvent.click(button('Close dialog'));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(posts()).toEqual([]);
  });

  it('says that everybody is allowed, and Close ends the notice', async () => {
    replies.members = people(ME);
    const dialog = await show();
    expect(dialog).toHaveTextContent('Everybody there is allowed already.');
    expect(posts()).toEqual([]);
    fireEvent.click(button('Close'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(posts()).toEqual([['done', TARGET]]);
  });

  it('keeps the checks and the notice when the server refuses, and shows its text', async () => {
    replies.allow = { status: 409, body: { error: 'The list is full.' } };
    await show();
    fireEvent.click(box(/^Cy/));
    fireEvent.click(button('Add people'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The list is full.');
    expect(box(/^Cy/)).toBeChecked();
    expect(button('Add people')).toBeEnabled();
    expect(posts().map(([name]) => name)).toEqual(['allowlist']);
  });

  it('says why the people cannot be read, reads them again, and offers Settings', async () => {
    replies.members = { status: 502, body: { error: 'Slack did not answer.' } };
    await show();
    expect(await screen.findByText('Slack did not answer.')).toBeInTheDocument();
    const settings = screen.getByRole('link', { name: 'Open in Settings' });
    expect(settings).toHaveAttribute('href', '/settings?add-people=slack&install=T1&place=C1#anywhere-integrations');
    expect(fireEvent.click(settings)).toBe(false);
    expect(useAddPeopleStore.getState().target).toEqual(TARGET);
    expect(openSection).toHaveBeenCalledWith('anywhere-integrations');
    expect(onClose).toHaveBeenCalledTimes(1);

    replies.members = people(ME, BO);
    fireEvent.click(button('Try again'));
    expect(await screen.findByRole('checkbox', { name: /^Bo/ })).not.toBeChecked();
    expect(posts()).toEqual([]);
  });

  it.each([
    ['the list is empty', () => { replies.members = people(); }, 'Overdeck could not see who is there.', 1],
    ['the connections cannot be read', () => { replies.installs = { status: 500, body: { error: 'No answer from overdeck.ai.' } }; }, 'No answer from overdeck.ai.', 0],
    ['overdeck.ai gave no connections', () => { replies.installs = { body: { installs: null, installsError: { code: 'x', message: 'Sign in again.' } } }; }, 'Sign in again.', 0],
    ['the connection is gone', () => { replies.installs = { body: { installs: [], installsError: null } }; }, 'This Slack connection is no longer there.', 0],
    ['another machine serves it', () => { here = { thisMachine: false, label: 'laptop' }; }, 'Only laptop can read who is there.', 0],
  ])('offers Try again and Settings when %s', async (_, arrange, text, memberReads) => {
    arrange();
    const dialog = await show();
    await waitFor(() => expect(dialog).toHaveTextContent(text));
    expect(button('Try again')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in Settings' })).toBeInTheDocument();
    expect(reads('/members')).toBe(memberReads);
    expect(posts()).toEqual([]);
  });
});
