/**
 * The Add-project form offers Jira as the issue tracker (PAN-5152 WI-25):
 * choosing it shows the Jira site field and the create request carries
 * tracker: 'jira' and the site.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../lib/wsTransport.js', () => ({
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'content-type': 'application/json' }),
}));

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/apiFetch.js', () => ({ fetchWithTimeout: fetchMock }));
vi.mock('../../../lib/telemetry.js', () => ({ capture: vi.fn() }));

import { AddProjectDialog } from './AddProjectDialog.js';
import type { ResolvedProjectIntent } from './projectCreateTypes.js';

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

const intent: ResolvedProjectIntent = {
  mode: 'new',
  key: 'acme',
  name: 'acme',
  path: '/home/op/Projects/acme',
  parentDir: '/home/op/Projects',
  homeDir: '/home/op',
  cloneUrl: null,
  provider: null,
  repoSlug: null,
  defaultBranch: null,
  remoteChecked: false,
  isGitRepository: false,
  gitRoot: null,
  proposedIssuePrefix: 'ACME',
  wouldClone: false,
  wouldGitInit: true,
  willCreateMainWorkspace: true,
  registeredKeyAtPath: null,
  findings: [],
};

function bodiesFor(url: string): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter(([calledUrl]) => calledUrl === url)
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string) => {
    if (url === '/api/projects/resolve') return Promise.resolve(json(intent));
    if (url === '/api/projects') return Promise.resolve(json({ key: 'acme', name: 'acme', path: '/home/op/Projects/acme' }));
    return Promise.resolve(json({}));
  });
  // Choosing Jira reads this machine's connected sites; here there are none to read.
  vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'down' }, 503)));
  sessionStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Add-project issue tracker choice (PAN-5152)', () => {
  it('shows the Jira site field and sends tracker: jira with the site', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AddProjectDialog variant="modal" initialMode="new" onCreated={onCreated} onCancel={() => {}} />
      </QueryClientProvider>,
    );

    await user.type(screen.getByLabelText('Project name'), 'acme');
    await user.click(screen.getByRole('button', { name: 'Options' }));
    expect(screen.queryByLabelText('Jira site URL')).toBeNull();

    await user.selectOptions(screen.getByLabelText('Issue tracker'), 'jira');
    const site = screen.getByLabelText('Jira site URL');
    expect(screen.getByText('The issue prefix is your Jira project key, for example ACME.')).toBeTruthy();
    await user.type(site, 'https://acme.atlassian.net');

    await waitFor(() => expect(bodiesFor('/api/projects/resolve').at(-1)).toMatchObject({
      tracker: 'jira',
      jiraSite: 'https://acme.atlassian.net',
    }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create project' }));

    await waitFor(() => expect(bodiesFor('/api/projects')).toHaveLength(1));
    expect(bodiesFor('/api/projects')[0]).toMatchObject({ tracker: 'jira', jiraSite: 'https://acme.atlassian.net' });
  });
});

describe('connected Jira sites as suggestions (PAN-6924)', () => {
  /** Opens the Jira site field with `integrations` as the dashboard's answer. */
  async function openField(integrations: Response) {
    const read = vi.fn(async (_url: string) => integrations);
    vi.stubGlobal('fetch', read);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AddProjectDialog variant="modal" initialMode="new" onCreated={vi.fn()} onCancel={() => {}} />
      </QueryClientProvider>,
    );
    await user.type(screen.getByLabelText('Project name'), 'acme');
    await user.click(screen.getByRole('button', { name: 'Options' }));
    await user.selectOptions(screen.getByLabelText('Issue tracker'), 'jira');
    await waitFor(() => expect(read).toHaveBeenCalledWith('/api/anywhere/integrations'));
    return { user, site: screen.getByLabelText('Jira site URL') as HTMLInputElement };
  }
  const suggestions = (site: HTMLInputElement) => [...(document.getElementById(site.getAttribute('list') ?? '')?.querySelectorAll('option') ?? [])].map((option) => option.value);
  const connected = () => json({
    jiraSignIn: 'available',
    jiraBindings: { defaultSite: null, sites: [
      { site: 'https://a.atlassian.net', state: 'selected', workspaceId: '1' },
      { site: 'https://b.atlassian.net', state: 'selected', workspaceId: '2' },
      { site: 'https://off.atlassian.net', state: 'disconnected', workspaceId: null },
    ] },
  });

  it('suggests each connected site, links to Connect Jira, and takes a suggestion', async () => {
    const { user, site } = await openField(connected());
    await waitFor(() => expect(suggestions(site)).toEqual(['https://a.atlassian.net', 'https://b.atlassian.net']));
    expect(screen.getByRole('link', { name: 'Connect Jira' })).toHaveAttribute('href', '/settings#tracker-keys-connect-jira');
    await user.type(site, 'https://b.atlassian.net');
    await waitFor(() => expect(bodiesFor('/api/projects/resolve').at(-1)).toMatchObject({ tracker: 'jira', jiraSite: 'https://b.atlassian.net' }));
  });

  it('links to the token form while the sign-in is not offered (PAN-8217)', async () => {
    await openField(json({ jiraSignIn: 'unavailable', jiraBindings: { defaultSite: null, sites: [] } }));
    expect(await screen.findByRole('link', { name: 'Add an API token' })).toHaveAttribute('href', '/settings#tracker-keys-connect-jira');
    expect(screen.queryByRole('link', { name: 'Connect Jira' })).toBeNull();
  });

  it('still sends a typed Data Center URL', async () => {
    const { user, site } = await openField(connected());
    await user.type(site, 'https://jira.example.com/jira');
    await waitFor(() => expect(bodiesFor('/api/projects/resolve').at(-1)).toMatchObject({ jiraSite: 'https://jira.example.com/jira' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(bodiesFor('/api/projects')[0]).toMatchObject({ jiraSite: 'https://jira.example.com/jira' }));
  });

  it('is the plain field when the list cannot be read', async () => {
    const { user, site } = await openField(json({ error: 'down' }, 503));
    expect(suggestions(site)).toEqual([]);
    expect(screen.queryByRole('link', { name: /Jira/ })).toBeNull();
    await user.type(site, 'https://a.atlassian.net');
    expect(site.value).toBe('https://a.atlassian.net');
  });
});
