/** PAN-6603 WI-3: the channel defaults of a Slack install against a mocked `fetch`. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { SlackChannelDefaults } from '../SlackChannelDefaults';
import type { IntegrationInstallRow, SlackChannelsResponse } from '../integrationsApi';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const PATH = '/api/anywhere/integrations/slack/T0123ABCD/channels';
const INSTALL: IntegrationInstallRow = {
  provider: 'slack',
  workspaceId: 'T0123ABCD',
  workspaceName: 'Acme',
  environmentId: 'env-this',
  status: 'active',
  installedAt: 1_700_000_000_000,
  installer: { id: 'U0INSTALL', name: 'Iris' },
  allowlist: [],
  target: { thisMachine: true, label: 'desk' },
};
const VIEW: SlackChannelsResponse = {
  channels: [
    { id: 'C0AAA', name: 'app', isPrivate: false },
    { id: 'G0BBB', name: 'ops', isPrivate: true },
    { id: 'C0CCC', name: 'web', isPrivate: false },
  ],
  truncated: false,
  channelProjects: { C0CCC: 'site', D0GONE: 'old-key' },
  projects: [{ key: 'krux', name: 'Krux' }, { key: 'site', name: 'site' }],
};

let view: SlackChannelsResponse;
let postAnswer: () => Response | Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;

function json(status: number, body: unknown): Response {
  return { status, ok: status < 300, json: () => Promise.resolve(body) } as Response;
}

const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([url, init]) => ({ url, body: JSON.parse(String((init as RequestInit).body)) as unknown }));
const select = (label: string) => screen.getByRole('combobox', { name: `Default project for ${label}` });
const rowIds = () => [...document.querySelectorAll('[data-channel-id]')].map((row) => row.getAttribute('data-channel-id'));

function show(install: IntegrationInstallRow = INSTALL) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SlackChannelDefaults install={install} />
    </QueryClientProvider>,
  );
}

async function openEditor() {
  show();
  await userEvent.click(screen.getByRole('button', { name: 'Channel defaults' }));
  await screen.findByLabelText('Filter channels');
}

beforeEach(() => {
  toastError.mockReset();
  view = VIEW;
  postAnswer = () => json(200, { channelProjects: { ...VIEW.channelProjects, C0AAA: 'krux' } });
  fetchMock = vi.fn((_url: string, init?: RequestInit) => Promise.resolve(init?.method === 'POST' ? postAnswer() : json(200, view)));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SlackChannelDefaults', () => {
  it('is closed at first and loads nothing before it opens', async () => {
    show();
    const button = screen.getByRole('button', { name: 'Channel defaults' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(fetchMock).not.toHaveBeenCalled();

    await userEvent.click(button);
    await screen.findByLabelText('Filter channels');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([PATH]);
  });

  it('lists channels with a default first, and stored entries that match no listed channel by id', async () => {
    await openEditor();
    expect(rowIds()).toEqual(['C0CCC', 'D0GONE', 'C0AAA', 'G0BBB']);
    expect(screen.getByText(/#ops/)).toHaveTextContent('#ops private');
    expect(screen.getByText(/D0GONE/)).toHaveTextContent('D0GONE (a channel Overdeck is not in, or one of another workspace)');
    expect(select('#web')).toHaveValue('site');
    // The unregistered key stays an option, so the select can show it.
    expect(select('D0GONE')).toHaveValue('old-key');
    expect(within(select('#app')).getAllByRole('option').map((option) => option.textContent)).toEqual(['Ask in the thread', 'Krux (krux)', 'site']);
  });

  it('sends one POST for a change and shows the stored project, without moving the row', async () => {
    await openEditor();
    await userEvent.selectOptions(select('#app'), 'krux');
    await waitFor(() => expect(select('#app')).toBeEnabled());
    expect(select('#app')).toHaveValue('krux');
    expect(posts()).toEqual([{ url: PATH, body: { channelId: 'C0AAA', projectKey: 'krux' } }]);
    expect(rowIds()).toEqual(['C0CCC', 'D0GONE', 'C0AAA', 'G0BBB']);
  });

  it('clears an entry with Ask in the thread', async () => {
    postAnswer = () => json(200, { channelProjects: { C0CCC: 'site' } });
    await openEditor();
    await userEvent.selectOptions(select('D0GONE'), 'Ask in the thread');
    await waitFor(() => expect(rowIds()).toEqual(['C0CCC', 'C0AAA', 'G0BBB']));
    expect(posts()).toEqual([{ url: PATH, body: { channelId: 'D0GONE', projectKey: null } }]);
  });

  it.each([
    ['a refusal', () => json(422, { error: 'config.yaml has a YAML syntax error' }), 'config.yaml has a YAML syntax error'],
    ['a lost connection', () => Promise.reject(new Error('Failed to fetch')), 'Failed to fetch'],
  ])('shows a toast and the stored value again after %s', async (_name, answer, text) => {
    postAnswer = answer;
    await openEditor();
    await userEvent.selectOptions(select('#web'), 'krux');
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(text));
    await waitFor(() => expect(select('#web')).toBeEnabled());
    expect(select('#web')).toHaveValue('site');
  });

  it('filters by name and shows at most 50 rows', async () => {
    view = { ...VIEW, truncated: true, channels: Array.from({ length: 60 }, (_, index) => ({ id: `C${1000 + index}`, name: `room-${index}`, isPrivate: false })) };
    await openEditor();
    expect(rowIds()).toHaveLength(50);
    expect(screen.getByText('Showing only some of the channels.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Filter channels'), '#room-59');
    expect(rowIds()).toEqual(['C1059']);
    await userEvent.type(screen.getByLabelText('Filter channels'), 'x');
    expect(screen.getByText('No channel matches.')).toBeInTheDocument();
  });

  it('says how to invite Overdeck when it is in no channel', async () => {
    view = { ...VIEW, channels: [], channelProjects: {} };
    await openEditor();
    expect(screen.getByText('Overdeck is in no channel yet. In Slack, write /invite @Overdeck in a channel, then open this again.')).toBeInTheDocument();
  });

  it('shows why the channels could not be loaded', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json(502, { error: 'Slack asked to slow down' })));
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Channel defaults' }));
    expect(await screen.findByText('Could not load channels: Slack asked to slow down')).toBeInTheDocument();
  });

  it('says where the defaults are kept on another machine, and sends no request', async () => {
    show({ ...INSTALL, target: { thisMachine: false, label: 'laptop' } });
    await userEvent.click(screen.getByRole('button', { name: 'Channel defaults' }));
    expect(screen.getByTestId('slack-channels-elsewhere')).toHaveTextContent('Channel defaults are kept on laptop. Open Settings there to change them.');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
