/** PAN-7720 WI-4: the space defaults of a Google Chat connection against a mocked `fetch`. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../../../lib/queryClientOptions';
import { useChatTieDialogStore } from '../../../chat/chatTies/ChatTieDialog';
import type { ChatTieRow } from '../../../chat/chatTies/chatTiesApi';
import { GoogleChatSpaceDefaults } from '../GoogleChatSpaceDefaults';
import type { IntegrationInstallRow, GoogleChatSpacesResponse } from '../integrationsApi';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const TIES_PATH = '/api/anywhere/chat-ties';
const PATH = '/api/anywhere/integrations/google-chat/1001/spaces';
const INSTALL: IntegrationInstallRow = {
  provider: 'google-chat',
  workspaceId: '1001',
  workspaceName: 'Ada Lovelace',
  environmentId: 'env-this',
  status: 'active',
  installedAt: 1_700_000_000_000,
  installer: { id: '1001', name: 'Ada Lovelace' },
  allowlist: [],
  target: { thisMachine: true, label: 'desk' },
};
const VIEW: GoogleChatSpacesResponse = {
  spaces: [
    { id: 'AAAA', name: 'Team' },
    { id: 'BBBB', name: 'web' },
    { id: 'CCCC', name: null },
  ],
  truncated: false,
  spaceProjects: { BBBB: 'site', '1e5': 'old-key' },
  projects: [{ key: 'krux', name: 'Krux' }, { key: 'site', name: 'site' }],
};

let view: GoogleChatSpacesResponse;
let postAnswer: () => Response | Promise<Response>;
let ties: ChatTieRow[];
let fetchMock: ReturnType<typeof vi.fn>;

function json(status: number, body: unknown): Response {
  return { status, ok: status < 300, json: () => Promise.resolve(body) } as Response;
}

const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([url, init]) => ({ url, body: JSON.parse(String((init as RequestInit).body)) as unknown }));
const select = (label: string) => screen.getByRole('combobox', { name: `Default project for ${label}` });
const rowIds = () => [...document.querySelectorAll('[data-space-id]')].map((row) => row.getAttribute('data-space-id'));

function show(install: IntegrationInstallRow = INSTALL) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { ...DEFAULT_QUERY_CLIENT_OPTIONS.queries, retry: false } } })}>
      <GoogleChatSpaceDefaults install={install} />
    </QueryClientProvider>,
  );
}

async function openEditor() {
  show();
  await userEvent.click(screen.getByRole('button', { name: 'Space defaults' }));
  await screen.findByLabelText('Filter spaces');
}

beforeEach(() => {
  toastError.mockReset();
  view = VIEW;
  postAnswer = () => json(200, { spaceProjects: { ...VIEW.spaceProjects, AAAA: 'krux' } });
  ties = [];
  fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.startsWith(TIES_PATH)) {
      if (init?.method === 'DELETE') ties = ties.filter(({ id }) => !url.endsWith(id));
      return Promise.resolve(json(200, { ties }));
    }
    return Promise.resolve(init?.method === 'POST' ? postAnswer() : json(200, view));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  useChatTieDialogStore.setState({ target: null });
  vi.unstubAllGlobals();
});

describe('GoogleChatSpaceDefaults', () => {
  it('loads nothing before it opens', async () => {
    show();
    const button = screen.getByRole('button', { name: 'Space defaults' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(fetchMock).not.toHaveBeenCalled();

    await userEvent.click(button);
    expect(await screen.findByText("A request that names no issue and no project goes to the space's default project. Without one, Overdeck asks in the thread.")).toBeInTheDocument();
    await screen.findByLabelText('Filter spaces');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([PATH, TIES_PATH]);
  });

  it('lists spaces with a default first, a space without a name by its id, and stored ids that are not listed', async () => {
    await openEditor();
    expect(rowIds()).toEqual(['BBBB', '1e5', 'AAAA', 'CCCC']);
    expect(select('web')).toHaveValue('site');
    expect(select('Space without a name (CCCC)')).toHaveValue('');
    expect(screen.getByText(/^1e5/)).toHaveTextContent('1e5 (a direct message, a space Overdeck has left, or one of another connection)');
    expect(select('1e5')).toHaveValue('old-key');
    expect(within(select('Team')).getAllByRole('option').map((option) => option.textContent)).toEqual(['Ask in the thread', 'Krux (krux)', 'site']);
  });

  it('sends one POST for a change and shows the stored project', async () => {
    await openEditor();
    await userEvent.selectOptions(select('Team'), 'krux');
    await waitFor(() => expect(select('Team')).toBeEnabled());
    expect(select('Team')).toHaveValue('krux');
    expect(posts()).toEqual([{ url: PATH, body: { spaceId: 'AAAA', projectKey: 'krux' } }]);
  });

  it('clears a stored id that is not listed with Ask in the thread', async () => {
    postAnswer = () => json(200, { spaceProjects: { BBBB: 'site' } });
    await openEditor();
    await userEvent.selectOptions(select('1e5'), 'Ask in the thread');
    await waitFor(() => expect(rowIds()).toEqual(['BBBB', 'AAAA', 'CCCC']));
    expect(posts()).toEqual([{ url: PATH, body: { spaceId: '1e5', projectKey: null } }]);
  });

  it('shows a toast and the stored value again after a refusal', async () => {
    postAnswer = () => json(422, { error: 'config.yaml has a YAML syntax error' });
    await openEditor();
    await userEvent.selectOptions(select('web'), 'krux');
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('config.yaml has a YAML syntax error'));
    await waitFor(() => expect(select('web')).toBeEnabled());
    expect(select('web')).toHaveValue('site');
  });

  it('says how to get a space into an empty list, and reads it again when it opens again', async () => {
    view = { ...VIEW, spaces: [], spaceProjects: {} };
    await openEditor();
    expect(screen.getByText('Overdeck knows no space yet. Add Overdeck to a Google Chat space and mention it there, then open this again.')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Space defaults' });
    view = VIEW;
    await userEvent.click(button);
    await userEvent.click(button);
    await waitFor(() => expect(rowIds()).toContain('AAAA'));
    expect(fetchMock.mock.calls.filter(([url]) => url === PATH)).toHaveLength(2);

    // A list with spaces is kept for a while, as every other list.
    await userEvent.click(button);
    await userEvent.click(button);
    expect(rowIds()).toContain('AAAA');
    expect(fetchMock.mock.calls.filter(([url]) => url === PATH)).toHaveLength(2);
  });

  it('says when the list is cut off, when nothing matches and why it could not be loaded', async () => {
    view = { ...VIEW, truncated: true };
    await openEditor();
    expect(screen.getByText('Showing only some of the spaces.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Filter spaces'), 'zzz');
    expect(screen.getByText('No space matches.')).toBeInTheDocument();
    cleanup();

    fetchMock.mockImplementation(() => Promise.resolve(json(502, { error: 'Google Chat did not answer. Try again.' })));
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Space defaults' }));
    expect(await screen.findByText('Could not load spaces: Google Chat did not answer. Try again.')).toBeInTheDocument();
  });

  it('says where the defaults are kept on another machine, and sends no request', async () => {
    show({ ...INSTALL, target: { thisMachine: false, label: 'laptop' } });
    await userEvent.click(screen.getByRole('button', { name: 'Space defaults' }));
    expect(screen.getByTestId('google-chat-spaces-elsewhere')).toHaveTextContent('Space defaults are kept on laptop. Open Settings there to change them.');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('a space that a conversation answers in (PAN-7880)', () => {
  it('offers the connection, and shows and ends it', async () => {
    ties = [{ id: 'tie-1', provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team', conversation: { name: 'otter', id: 42, title: 'Design work' }, state: 'ok', waiting: 0 }];
    await openEditor();
    expect(await screen.findByRole('link', { name: 'Design work' })).toHaveAttribute('href', '/conv/42');
    expect(select('Team')).toHaveDisplayValue('Not used while connected');
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect Team' }));
    await waitFor(() => expect(select('Team')).toBeEnabled());

    await userEvent.click(screen.getByRole('button', { name: 'Connect to a conversation… Team' }));
    expect(useChatTieDialogStore.getState().target).toEqual({ kind: 'place', place: { provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team' } });
  });
});
