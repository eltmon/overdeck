/**
 * PAN-6528 WI-8: the allowlist editor and member picker against a mocked `fetch`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { howToAskText } from '@overdeck/contracts';

import { useAddPeopleStore } from '../addPeopleLink';
import { IntegrationAllowlist } from '../IntegrationAllowlist';
import type { IntegrationInstallRow } from '../integrationsApi';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const INSTALL: IntegrationInstallRow = {
  provider: 'linear',
  workspaceId: 'ws-acme',
  workspaceName: 'Acme',
  environmentId: 'env-this',
  status: 'active',
  installedAt: 1_700_000_000_000,
  installer: { id: 'u-iris', name: 'Iris Installer' },
  allowlist: [
    { id: 'u-ann', name: 'Ann Lee' },
    { id: 'u-bob', name: 'Bob Stone' },
  ],
  target: { thisMachine: true, label: 'desk' },
};

const MEMBERS = {
  members: [
    { id: 'u-ann', name: 'Ann Lee', displayName: 'ann' },
    { id: 'u-carla', name: 'Carla Diaz', displayName: 'carla' },
    { id: 'u-dev', name: 'Dev Patel', displayName: 'dev' },
    { id: 'u-iris', name: 'Iris Installer', displayName: 'iris' },
  ],
  truncated: false,
};

let fetchMock: ReturnType<typeof vi.fn>;
let allowlistAnswer: { status: number; body: unknown };
let onInstalls: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

function renderEditor(install: IntegrationInstallRow = INSTALL) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <IntegrationAllowlist install={install} onInstalls={onInstalls} />
    </QueryClientProvider>,
  );
}

function postCalls() {
  return fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
}

function memberCalls() {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/members'));
}

describe('IntegrationAllowlist (PAN-6528 WI-8)', () => {
  beforeEach(() => {
    toastError.mockReset();
    onInstalls = vi.fn();
    allowlistAnswer = { status: 200, body: { installs: [{ ...INSTALL, allowlist: [{ id: 'u-bob', name: 'Bob Stone' }] }] } };
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/anywhere/integrations/linear/ws-acme/members') return Promise.resolve(jsonResponse(200, MEMBERS));
      if (url === '/api/anywhere/integrations/linear/ws-acme/allowlist' && init?.method === 'POST') {
        return Promise.resolve(jsonResponse(allowlistAnswer.status, allowlistAnswer.body));
      }
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists the installer without a Remove button and removes an allowlisted user with one POST', async () => {
    const user = userEvent.setup();
    renderEditor();

    expect(screen.getByText('Iris Installer (installer, always allowed)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Iris Installer' })).toBeNull();
    expect(screen.getByText('2 of 200 people besides the installer')).toBeInTheDocument();
    // PAN-7892: Linear does not wait yet.
    expect(screen.getByText('What these people write waits in To approve.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Remove Ann Lee' }));

    await waitFor(() => expect(onInstalls).toHaveBeenCalledTimes(1));
    expect(postCalls()).toHaveLength(1);
    expect(JSON.parse(String((postCalls()[0]?.[1] as RequestInit).body))).toEqual({ add: [], remove: ['u-ann'] });
    expect(onInstalls.mock.calls[0]?.[0][0].allowlist).toEqual([{ id: 'u-bob', name: 'Bob Stone' }]);
    expect(screen.queryByRole('button', { name: 'Copy text' })).toBeNull();
  });

  it('replaces the picker with where-to-go text on a machine that is not the target, and loads no members', async () => {
    const user = userEvent.setup();
    renderEditor({ ...INSTALL, target: { thisMachine: false, label: 'laptop' } });

    await user.click(screen.getByRole('button', { name: 'Add people' }));

    expect(screen.getByTestId('integration-members-elsewhere')).toHaveTextContent(
      'Only laptop can read the Linear member list. Open Settings there to add people.',
    );
    expect(screen.queryByLabelText('Filter members')).toBeNull();
    expect(memberCalls()).toHaveLength(0);
  });

  it('filters the members, disables already-allowed ones, and allows a member with one POST', async () => {
    const user = userEvent.setup();
    renderEditor();

    await user.click(screen.getByRole('button', { name: 'Add people' }));
    const picker = await screen.findByTestId('integration-member-picker');
    await within(picker).findByRole('button', { name: 'Allow Carla Diaz' });
    const allowedButtons = within(picker).getAllByRole('button', { name: 'Allowed' });
    expect(allowedButtons).toHaveLength(2); // Ann (allowlisted) and Iris (installer)
    for (const button of allowedButtons) expect(button).toBeDisabled();

    await user.type(within(picker).getByLabelText('Filter members'), 'dev');
    expect(within(picker).queryByRole('button', { name: 'Allow Carla Diaz' })).toBeNull();
    await user.click(within(picker).getByRole('button', { name: 'Allow Dev Patel' }));

    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(JSON.parse(String((postCalls()[0]?.[1] as RequestInit).body))).toEqual({ add: [{ id: 'u-dev', name: 'Dev Patel' }], remove: [] });
    expect(memberCalls()).toHaveLength(1);
    // PAN-8019: Linear gets no text to post.
    await waitFor(() => expect(onInstalls).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Copy text' })).toBeNull();
  });

  it('closes the picker on Escape and returns focus to Add people', async () => {
    const user = userEvent.setup();
    renderEditor();
    const add = screen.getByRole('button', { name: 'Add people' });

    await user.click(add);
    const input = await screen.findByLabelText('Filter members');
    input.focus();
    await user.keyboard('{Escape}');

    expect(screen.queryByTestId('integration-member-picker')).toBeNull();
    expect(add).toHaveFocus();
  });

  it('shows a 409 error text from the allowlist POST in a toast', async () => {
    const user = userEvent.setup();
    allowlistAnswer = { status: 409, body: { error: 'The allowlist holds at most 200 people besides the installer', code: 'allowlist_full' } };
    renderEditor();

    await user.click(screen.getByRole('button', { name: 'Add people' }));
    await user.click(await screen.findByRole('button', { name: 'Allow Carla Diaz' }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('The allowlist holds at most 200 people besides the installer'));
    expect(onInstalls).not.toHaveBeenCalled();
  });

  describe('the text to post after Allow (PAN-8019)', () => {
    const PEOPLE = { members: [{ id: '1002', name: 'Bo', displayName: 'Bo' }], truncated: false };
    const chat = (provider: string): IntegrationInstallRow => ({ ...INSTALL, provider: provider as IntegrationInstallRow['provider'], workspaceId: 'T1', allowlist: [{ id: '1003', name: 'Cy' }] });

    it.each([['slack', 'channel'], ['google-chat', 'space']] as const)('%s: stands below the list until Close', async (provider, room) => {
      const user = userEvent.setup();
      fetchMock.mockImplementation((url: string) => Promise.resolve(jsonResponse(200, String(url).endsWith('/members') ? PEOPLE : { installs: [chat(provider)] })));
      renderEditor(chat(provider));
      expect(screen.queryByRole('button', { name: 'Copy text' })).toBeNull();

      await user.click(screen.getByRole('button', { name: 'Add people' }));
      await user.click(await screen.findByRole('button', { name: 'Allow Bo' }));

      const offer = await screen.findByTestId('how-to-ask');
      expect(offer.textContent).toContain(`Post this in the ${room}, so that the others know how to ask.`);
      expect(offer.textContent).toContain(howToAskText(provider));
      expect(within(offer).getByRole('button', { name: 'Copy text' })).toBeInTheDocument();
      await user.click(within(offer).getByRole('button', { name: 'Close' }));
      expect(screen.queryByTestId('how-to-ask')).toBeNull();
    });

    it('does not appear after Remove or after a refused Allow', async () => {
      const user = userEvent.setup();
      let status = 200;
      fetchMock.mockImplementation((url: string) => Promise.resolve(String(url).endsWith('/members')
        ? jsonResponse(200, PEOPLE)
        : jsonResponse(status, status === 200 ? { installs: [chat('slack')] } : { error: 'The allowlist is full' })));
      renderEditor(chat('slack'));

      await user.click(screen.getByRole('button', { name: 'Remove Cy' }));
      await waitFor(() => expect(onInstalls).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('how-to-ask')).toBeNull();

      status = 409;
      await user.click(screen.getByRole('button', { name: 'Add people' }));
      await user.click(await screen.findByRole('button', { name: 'Allow Bo' }));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith('The allowlist is full'));
      expect(screen.queryByTestId('how-to-ask')).toBeNull();
    });
  });

  it('notes a truncated member list', async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { ...MEMBERS, truncated: true })));
    renderEditor();

    await user.click(screen.getByRole('button', { name: 'Add people' }));

    expect(await screen.findByText('Showing the first 1000 members')).toBeInTheDocument();
  });

  describe('on a Slack install (PAN-6603)', () => {
    const SLACK: IntegrationInstallRow = { ...INSTALL, provider: 'slack', workspaceId: 'T0123ABCD', allowlist: [] };

    it('allows a person with one POST to the slack path', async () => {
      const user = userEvent.setup();
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(jsonResponse(200, String(url).endsWith('/members') ? MEMBERS : { installs: [SLACK] })));
      renderEditor(SLACK);
      expect(screen.getByText('What these people write waits in To approve.')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Add people' }));
      await user.click(await screen.findByRole('button', { name: 'Allow Dev Patel' }));

      await waitFor(() => expect(onInstalls).toHaveBeenCalledTimes(1));
      expect(memberCalls().map(([url]) => String(url))).toEqual(['/api/anywhere/integrations/slack/T0123ABCD/members']);
      expect(postCalls()).toHaveLength(1);
      expect(postCalls()[0]?.[0]).toBe('/api/anywhere/integrations/slack/T0123ABCD/allowlist');
      expect(JSON.parse(String((postCalls()[0]?.[1] as RequestInit).body))).toEqual({ add: [{ id: 'u-dev', name: 'Dev Patel' }], remove: [] });
    });

    it('names Slack on another machine, and points to the CLI when the list is cut off', async () => {
      const user = userEvent.setup();
      const { unmount } = renderEditor({ ...SLACK, target: { thisMachine: false, label: 'laptop' } });
      await user.click(screen.getByRole('button', { name: 'Add people' }));
      expect(screen.getByTestId('integration-members-elsewhere')).toHaveTextContent('Only laptop can read the Slack member list. Open Settings there to add people.');
      unmount();

      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { ...MEMBERS, truncated: true })));
      renderEditor(SLACK);
      await user.click(screen.getByRole('button', { name: 'Add people' }));
      expect(await screen.findByText('Showing only some of the people. Add anyone else with pan integrations allow <member id> --name <name>.')).toBeInTheDocument();
    });
  });

  describe('on a Google Chat connection (PAN-7720)', () => {
    const ADA: IntegrationInstallRow = { ...INSTALL, provider: 'google-chat', workspaceId: '1001', workspaceName: 'Ada Lovelace', installer: { id: '1001', name: 'Ada Lovelace' }, allowlist: [] };
    const PEOPLE = { members: [{ id: '1001', name: 'Ada Lovelace', displayName: 'Ada Lovelace' }, { id: '1002', name: 'Bo', displayName: 'Bo' }], truncated: false };

    it('allows a person with one POST to the google-chat path', async () => {
      const user = userEvent.setup();
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(jsonResponse(200, String(url).endsWith('/members') ? PEOPLE : { installs: [ADA] })));
      renderEditor(ADA);
      expect(screen.getByText('Ada Lovelace (connected, always allowed)')).toBeInTheDocument();
      expect(screen.getByText('0 of 200 people besides the connected person')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Add people' }));
      await user.click(await screen.findByRole('button', { name: 'Allow Bo' }));

      await waitFor(() => expect(onInstalls).toHaveBeenCalledTimes(1));
      expect(postCalls().map(([url]) => url)).toEqual(['/api/anywhere/integrations/google-chat/1001/allowlist']);
      expect(JSON.parse(String((postCalls()[0]?.[1] as RequestInit).body))).toEqual({ add: [{ id: '1002', name: 'Bo' }], remove: [] });
    });

    it('says how to get people into an empty list, and reads it again when it opens again', async () => {
      const user = userEvent.setup();
      let people: unknown = { members: [], truncated: false };
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, people)));
      renderEditor(ADA);
      const add = screen.getByRole('button', { name: 'Add people' });

      await user.click(add);
      expect(await screen.findByText('Nobody to choose from yet. Add Overdeck to a Google Chat space and mention it there, then open this again.')).toBeInTheDocument();
      expect(screen.queryByText('No member matches.')).toBeNull();
      await user.click(add);
      people = PEOPLE;
      await user.click(add);
      expect(await screen.findByRole('button', { name: 'Allow Bo' })).toBeInTheDocument();
      expect(memberCalls()).toHaveLength(2);

      // A list with people is kept for a minute.
      await user.click(add);
      await user.click(add);
      expect(await screen.findByRole('button', { name: 'Allow Bo' })).toBeInTheDocument();
      expect(memberCalls()).toHaveLength(2);
      await user.type(screen.getByLabelText('Filter members'), 'zzz');
      expect(screen.getByText('No member matches.')).toBeInTheDocument();
    });

    it('says where a cut list comes from, and names Google Chat on another machine', async () => {
      const user = userEvent.setup();
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { ...PEOPLE, truncated: true })));
      const { unmount } = renderEditor(ADA);
      await user.click(screen.getByRole('button', { name: 'Add people' }));
      expect(await screen.findByText('Showing only some of the people, from the spaces where Overdeck was used last. For somebody else, mention Overdeck in a space with them, then open this again.')).toBeInTheDocument();
      unmount();

      renderEditor({ ...ADA, target: { thisMachine: false, label: 'laptop' } });
      await user.click(screen.getByRole('button', { name: 'Add people' }));
      expect(screen.getByTestId('integration-members-elsewhere')).toHaveTextContent('Only laptop can read the Google Chat member list. Open Settings there to add people.');
    });
  });

  describe('with the people of one place (PAN-7895)', () => {
    const ADA: IntegrationInstallRow = { ...INSTALL, provider: 'google-chat', workspaceId: '1001', workspaceName: 'Ada Lovelace', installer: { id: '1001', name: 'Ada Lovelace' }, allowlist: [] };
    const BO = { id: '1002', name: 'Bo', displayName: 'Bo' };
    const CY = { id: '1003', name: 'Cy', displayName: 'Cy' };
    const TARGET = { provider: 'google-chat', workspaceId: '1001', place: 'AAAA' } as const;
    let placeName: string | null;

    /** Hands the store's place to the editor, as the panel does. */
    function Host({ install }: { install: IntegrationInstallRow }) {
      const target = useAddPeopleStore((s) => s.target);
      return <IntegrationAllowlist install={install} place={target?.place ?? null} onInstalls={onInstalls} />;
    }

    function renderHost(install: IntegrationInstallRow = ADA) {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return render(
        <QueryClientProvider client={queryClient}>
          <Host install={install} />
        </QueryClientProvider>,
      );
    }

    const doneCalls = () => postCalls().filter(([url]) => String(url) === '/api/anywhere/chat-places/done').map(([, init]) => JSON.parse(String((init as RequestInit).body)) as unknown);
    const listCalls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/members'));

    beforeEach(() => {
      placeName = 'Team';
      useAddPeopleStore.setState({ target: TARGET });
      fetchMock.mockImplementation((url: string) =>
        Promise.resolve(jsonResponse(200, String(url).endsWith('?place=AAAA')
          ? { members: [BO], truncated: false, place: { id: 'AAAA', name: placeName } }
          : { members: [BO, CY], truncated: false })));
    });
    afterEach(() => useAddPeopleStore.setState({ target: null }));

    it('is open by itself with the name of the place and only its people; Show everybody gives the whole list', async () => {
      const user = userEvent.setup();
      renderHost();

      expect(await screen.findByRole('heading', { name: 'People of “Team”' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Allow Bo' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Allow Cy' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Add people' })).toHaveAttribute('aria-expanded', 'true');

      await user.click(screen.getByRole('button', { name: 'Show everybody' }));

      expect(await screen.findByRole('button', { name: 'Allow Cy' })).toBeInTheDocument();
      expect(screen.queryByRole('heading')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Show everybody' })).toBeNull();
      expect(screen.getByLabelText('Filter members')).toHaveFocus();
      expect(listCalls()).toEqual(['/api/anywhere/integrations/google-chat/1001/members?place=AAAA', '/api/anywhere/integrations/google-chat/1001/members']);
    });

    it.each([
      ['google-chat', 'People of this space'],
      ['slack', 'People of this channel'],
    ] as const)('has a heading without a name on %s', async (provider, heading) => {
      placeName = null;
      renderHost({ ...ADA, provider });
      await screen.findByRole('button', { name: 'Allow Bo' });
      expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
    });

    it('is closed by Add people, and opens again with everybody', async () => {
      const user = userEvent.setup();
      renderHost();
      const add = screen.getByRole('button', { name: 'Add people' });
      await user.click(add);
      expect(screen.queryByTestId('integration-member-picker')).toBeNull();
      expect(useAddPeopleStore.getState().target).toBeNull();
      await user.click(add);
      expect(await screen.findByRole('button', { name: 'Allow Cy' })).toBeInTheDocument();
    });

    it('ends the notice of the place once, when its people are shown', async () => {
      const user = userEvent.setup();
      renderHost();
      await screen.findByRole('button', { name: 'Allow Bo' });
      await waitFor(() => expect(doneCalls()).toEqual([TARGET]));
      await user.click(screen.getByRole('button', { name: 'Show everybody' }));
      await screen.findByRole('button', { name: 'Allow Cy' });
      expect(postCalls()).toHaveLength(1);
    });

    it.each([
      ['the people did not load', 502, { error: 'Google Chat did not answer. Try again.' }, 'Could not load members: Google Chat did not answer. Try again.'],
      ['the list is empty', 200, { members: [], truncated: false, place: { id: 'AAAA', name: 'Team' } }, /^Nobody to choose from yet/],
    ])('keeps the notice when %s', async (_name, status, body, text) => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(status, body)));
      renderHost();
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(postCalls()).toEqual([]);
    });

    it('keeps the notice while the filter hides everybody', async () => {
      const user = userEvent.setup();
      const answers = fetchMock.getMockImplementation()!;
      let load = (): void => undefined;
      const loaded = new Promise<void>((resolve) => { load = resolve; });
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method !== 'POST') await loaded;
        return answers(url, init) as Promise<Response>;
      });
      renderHost();
      await user.type(screen.getByLabelText('Filter members'), 'Cy');
      load();
      expect(await screen.findByText('No member matches.')).toBeInTheDocument();
      expect(doneCalls()).toEqual([]);
      await user.clear(screen.getByLabelText('Filter members'));
      expect(await screen.findByRole('button', { name: 'Allow Bo' })).toBeInTheDocument();
      await waitFor(() => expect(doneCalls()).toEqual([TARGET]));
    });

    it('still lists the people when the notice could not be ended', async () => {
      const answers = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, init?: RequestInit) => (init?.method === 'POST' ? Promise.reject(new Error('offline')) : answers(url, init) as Promise<Response>));
      renderHost();
      expect(await screen.findByRole('button', { name: 'Allow Bo' })).toBeInTheDocument();
      await waitFor(() => expect(doneCalls()).toHaveLength(1));
      expect(toastError).not.toHaveBeenCalled();
    });

    it('is closed by Escape', async () => {
      const user = userEvent.setup();
      renderHost();
      (await screen.findByLabelText('Filter members')).focus();
      await user.keyboard('{Escape}');
      expect(screen.queryByTestId('integration-member-picker')).toBeNull();
      expect(useAddPeopleStore.getState().target).toBeNull();
    });

    it('says where to go on another machine, and loads nothing', () => {
      renderHost({ ...ADA, target: { thisMachine: false, label: 'laptop' } });
      expect(screen.getByTestId('integration-members-elsewhere')).toHaveTextContent('Only laptop can read the Google Chat member list.');
      expect(listCalls()).toEqual([]);
    });
  });
});
