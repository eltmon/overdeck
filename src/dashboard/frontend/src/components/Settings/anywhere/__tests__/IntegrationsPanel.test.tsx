/**
 * PAN-6528 WI-7a: the Integrations panel's states, Refresh with `?fresh=1`, the install rows and
 * the recorded requests, against a mocked `fetch`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { DialogProvider } from '../../../DialogProvider';
import { useAddPeopleStore } from '../addPeopleLink';
import { IntegrationsPanel } from '../IntegrationsPanel';
import type { IntegrationInstallRow, IntegrationRequestRow, IntegrationsResponse } from '../integrationsApi';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError } }));
const openSection = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/settingsSection', () => ({ openSettingsSection: openSection }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const ACTIVE: IntegrationInstallRow = {
  provider: 'linear',
  workspaceId: 'ws-acme',
  workspaceName: 'Acme',
  environmentId: 'env-this',
  status: 'active',
  installedAt: Date.now() - 3_600_000,
  installer: { id: 'u-installer', name: 'Iris Installer' },
  allowlist: [{ id: 'u-ann', name: 'Ann Lee' }],
  target: { thisMachine: true, label: 'desk' },
};

const BROKEN: IntegrationInstallRow = {
  ...ACTIVE,
  workspaceId: 'ws-beta',
  workspaceName: 'Beta',
  environmentId: 'env-laptop',
  status: 'reconnect',
  // 30 days after a refusal on Jan 2, 2027 at noon UTC: what the Linear host answers in install-unrenewed.test.ts.
  deletesAt: Date.UTC(2027, 1, 1, 12),
  allowlist: [],
  target: { thisMachine: false, label: 'laptop' },
};

function request(deliveryId: string, overrides: Partial<IntegrationRequestRow> = {}): IntegrationRequestRow {
  return {
    at: Date.now() - 60_000,
    deliveryId,
    provider: 'linear',
    installationId: 'ws-acme',
    action: 'created',
    disposition: 'dashboard',
    actorId: 'u-ann',
    subject: { tracker: 'linear', ref: 'ENG-7', url: 'https://linear.app/acme/issue/ENG-7' },
    ...overrides,
  };
}

function response(overrides: Partial<IntegrationsResponse> = {}): IntegrationsResponse {
  return {
    directory: { signedIn: true, state: 'online' },
    environmentId: 'env-this',
    installs: [ACTIVE, BROKEN],
    installsError: null,
    requests: [request('d-1')],
    delegation: { linear: false },
    ...overrides,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

function answerGet(status: number, body: unknown, fresh?: { status: number; body: unknown }) {
  fetchMock = vi.fn((input: string | URL | Request) => {
    const url = input.toString();
    if (url === '/api/anywhere/integrations?fresh=1' && fresh) return Promise.resolve(jsonResponse(fresh.status, fresh.body));
    if (url === '/api/anywhere/integrations') return Promise.resolve(jsonResponse(status, body));
    return Promise.resolve(jsonResponse(404, { error: 'not found' }));
  });
  vi.stubGlobal('fetch', fetchMock);
}

function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <IntegrationsPanel />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

function panelRoot(): HTMLElement {
  const root = document.querySelector('[data-component="anywhere-integrations-panel"]');
  if (!(root instanceof HTMLElement)) throw new Error('no integrations panel');
  return root;
}

function installRow(workspaceId: string): HTMLElement {
  const row = document.querySelector(`[data-install-id="${workspaceId}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`no row for ${workspaceId}`);
  return row;
}

describe('IntegrationsPanel (PAN-6528 WI-7a)', () => {
  beforeEach(() => {
    answerGet(200, response());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the loading text while the list loads', () => {
    fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
    expect(screen.getByText('Loading integrations…')).toBeInTheDocument();
  });

  it('marks the panel data-state loading while the list loads', () => {
    fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
    expect(panelRoot()).toHaveAttribute('data-state', 'loading');
    expect(screen.getByText('Loading integrations…')).toBeInTheDocument();
  });

  it('marks the panel data-state ready once the list loads', async () => {
    renderPanel();
    await waitFor(() => expect(panelRoot()).toHaveAttribute('data-state', 'ready'));
  });

  it('marks the panel data-state error when the load fails', async () => {
    answerGet(500, { error: 'boom' });
    renderPanel();
    await waitFor(() => expect(panelRoot()).toHaveAttribute('data-state', 'error'));
    expect(screen.getByText('Could not load integrations: boom')).toBeInTheDocument();
  });

  it('marks the panel data-state error on a 403', async () => {
    answerGet(403, { error: 'admin scope required' });
    renderPanel();
    await waitFor(() => expect(panelRoot()).toHaveAttribute('data-state', 'error'));
    expect(screen.getByText('This device cannot manage integrations. Open Settings on the machine itself.')).toBeInTheDocument();
  });

  it('shows a Jira sign-in with its site and machine, managed under Tracker Keys (PAN-6924)', async () => {
    const jira: IntegrationInstallRow = {
      ...ACTIVE,
      provider: 'jira',
      workspaceId: 'ab'.repeat(32),
      workspaceName: 'https://acme.atlassian.net',
      status: 'reconnect',
      deletesAt: Date.UTC(2027, 0, 31, 12),
      installer: { id: 'hash', name: 'Jira user' },
      allowlist: [],
      jira: { site: 'https://acme.atlassian.net', cloudId: 'cloud-1' },
      target: { thisMachine: false, label: 'laptop' },
    };
    answerGet(200, response({ installs: [ACTIVE, jira] }));
    renderPanel();
    await screen.findByText('https://acme.atlassian.net');
    const row = within(installRow(jira.workspaceId));
    expect(row.getByText(/Jira sign-in on laptop/)).toBeInTheDocument();
    expect(row.getByText('Needs reconnect')).toBeInTheDocument();
    expect(row.getByText('Reconnect in Tracker Keys by Jan 31, 2027. After that, overdeck.ai deletes this sign-in.')).toBeInTheDocument();
    expect(row.getAllByRole('button').map((button) => button.textContent)).toEqual(['Manage in Tracker Keys']);
    expect(row.queryByText(/allow/i)).not.toBeInTheDocument();

    await userEvent.click(row.getByRole('button', { name: 'Manage in Tracker Keys' }));
    expect(openSection).toHaveBeenCalledWith('tracker-keys');

    // The Linear row beside it keeps its own controls.
    const linear = within(installRow(ACTIVE.workspaceId));
    expect(linear.getByRole('button', { name: 'Uninstall' })).toBeInTheDocument();
    expect(linear.getAllByText(/always allowed/).length).toBeGreaterThan(0);
  });

  it('names a Jira sign-in of this machine when jiraPerson is known (PAN-6978)', async () => {
    const jira: IntegrationInstallRow = {
      ...ACTIVE,
      provider: 'jira',
      workspaceId: 'ab'.repeat(32),
      workspaceName: 'https://acme.atlassian.net',
      installer: { id: 'hash', name: 'Jira user' },
      allowlist: [],
      jira: { site: 'https://acme.atlassian.net', cloudId: 'cloud-1' },
      target: { thisMachine: true, label: 'desk' },
      jiraPerson: 'Jo Jira',
    };
    answerGet(200, response({ installs: [jira] }));
    renderPanel();
    await screen.findByText('https://acme.atlassian.net');
    const row = within(installRow(jira.workspaceId));
    expect(row.getByText(/Jira sign-in of Jo Jira on this machine/)).toBeInTheDocument();
  });

  it('shows the empty state', async () => {
    answerGet(200, response({ installs: [], requests: [] }));
    renderPanel();
    expect(await screen.findByText('No Linear or Slack workspace has installed Overdeck yet, and no Google Chat is connected.')).toBeInTheDocument();
    expect(screen.getByText('No recorded requests.')).toBeInTheDocument();
  });

  it('shows the signed-out state', async () => {
    answerGet(200, response({ directory: { signedIn: false, state: 'off' }, installs: null, installsError: { code: 'offline', message: 'Sign in with pan account login' } }));
    renderPanel();
    expect(await screen.findByText('Sign in to overdeck.ai to connect Linear, Slack or Google Chat: run pan account login.')).toBeInTheDocument();
  });

  it('shows the offline message and still lists the recorded requests', async () => {
    answerGet(
      200,
      response({
        directory: { signedIn: true, state: 'connecting' },
        installs: null,
        installsError: { code: 'offline', message: 'Wait for the overdeck.ai directory to connect' },
        requests: [request('d-1'), request('d-2', { actorId: 'u-unknown', subject: null, disposition: 'run' })],
      }),
    );
    renderPanel();
    expect(await screen.findByText('Wait for the overdeck.ai directory to connect')).toBeInTheDocument();
    expect(document.querySelector('[data-request-id="d-1"]')).not.toBeNull();
    const second = document.querySelector('[data-request-id="d-2"]') as HTMLElement;
    expect(second).toHaveTextContent('by u-unknown');
    expect(second).toHaveTextContent('Recorded; no handler ran it');
  });

  it('shows that a recorded Jira request ran nothing and points to the dashboard (PAN-6508)', async () => {
    const jira = request('d-jira', {
      provider: 'jira',
      installationId: 'https://acme.atlassian.net',
      action: 'start',
      actorId: 'acc-dana',
      subject: { tracker: 'jira', ref: 'ACME-12', url: 'https://acme.atlassian.net/browse/ACME-12' },
    });
    answerGet(200, response({ requests: [jira, request('d-linear')] }));
    renderPanel();
    await screen.findByText(/ACME-12/);
    const row = document.querySelector('[data-request-id="d-jira"]') as HTMLElement;
    expect(row).toHaveTextContent('Recorded; nothing ran. Open the issue in the dashboard');
    expect(row).not.toHaveTextContent('delegation is off');
    expect(document.querySelector('[data-request-id="d-linear"]')).toHaveTextContent('Recorded; delegation is off, so nothing ran');
  });

  it('shows the denied text for a 403', async () => {
    answerGet(403, { error: 'admin scope required' });
    renderPanel();
    expect(await screen.findByText('This device cannot manage integrations. Open Settings on the machine itself.')).toBeInTheDocument();
  });

  it('shows the error text for another failure', async () => {
    answerGet(500, { error: 'Integration request failed' });
    renderPanel();
    expect(await screen.findByText('Could not load integrations: Integration request failed')).toBeInTheDocument();
  });

  it('renders the installs, their target machine, status and installer, and the delegation line', async () => {
    renderPanel();
    await screen.findByText('Acme');
    const acme = installRow('ws-acme');
    expect(within(acme).getByText('Active')).toBeInTheDocument();
    expect(acme).toHaveTextContent('Events go to this machine');
    expect(acme).toHaveTextContent('Iris Installer (always allowed)');
    const beta = installRow('ws-beta');
    expect(within(beta).getByText('Needs reconnect')).toBeInTheDocument();
    expect(beta).toHaveTextContent('Events go to laptop');
    expect(within(beta).getByText('Reconnect by Feb 1, 2027. After that, overdeck.ai deletes this installation and its allowlist.')).toBeInTheDocument();
    expect(acme).not.toHaveTextContent('overdeck.ai deletes');
    expect(screen.getByTestId('integrations-delegation')).toHaveTextContent('Delegation is off on this machine. Set integrations.linear.delegation: true');
  });

  it('names no day when the directory is older than PAN-7697', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, response({ installs: [{ ...BROKEN, deletesAt: undefined }] }))));
    renderPanel();
    await screen.findByText('Beta');
    expect(within(installRow('ws-beta')).getByText('Needs reconnect')).toBeInTheDocument();
    expect(installRow('ws-beta')).not.toHaveTextContent(/Reconnect by|overdeck\.ai deletes/);
  });

  it('shows an allowlisted user name in place of the actor id, with the subject link', async () => {
    renderPanel();
    const row = (await waitFor(() => {
      const found = document.querySelector('[data-request-id="d-1"]');
      if (!found) throw new Error('no request row');
      return found;
    })) as HTMLElement;
    expect(row).toHaveTextContent('by Ann Lee');
    expect(row).not.toHaveTextContent('u-ann');
    expect(row).toHaveTextContent('Recorded; delegation is off, so nothing ran');
    const link = within(row).getByRole('link', { name: 'ENG-7' });
    expect(link).toHaveAttribute('href', 'https://linear.app/acme/issue/ENG-7');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('Refresh requests ?fresh=1 and the returned installs replace the rows', async () => {
    const user = userEvent.setup();
    const fresh = response({ installs: [{ ...ACTIVE, workspaceId: 'ws-new', workspaceName: 'Newco' }], delegation: { linear: true } });
    answerGet(200, response(), { status: 200, body: fresh });
    renderPanel();
    await screen.findByText('Acme');

    await user.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByText('Newco')).toBeInTheDocument();
    expect(screen.queryByText('Acme')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/anywhere/integrations?fresh=1')).toHaveLength(1);
    expect(screen.getByTestId('integrations-delegation')).toHaveTextContent('Delegation is on on this machine.');
  });
});

describe('IntegrationsPanel install, reconnect and uninstall (PAN-6528 WI-7b)', () => {
  const INSTALL_URL = 'https://overdeck.ai/i/linear/install?state=acct.nonce-secret';
  let installAnswer: { status: number; body: unknown };
  let deleteAnswer: { status: number; body: unknown };

  function methodCalls(method: string) {
    return fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === method);
  }

  beforeEach(() => {
    toastError.mockReset();
    installAnswer = { status: 200, body: { url: INSTALL_URL, expiresAt: Date.now() + 900_000 } };
    deleteAnswer = { status: 200, body: { installs: [BROKEN] } };
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/anywhere/integrations' && !init?.method) return Promise.resolve(jsonResponse(200, response()));
      if (url === '/api/anywhere/integrations/install' && init?.method === 'POST') {
        return Promise.resolve(jsonResponse(installAnswer.status, installAnswer.body));
      }
      if (url === '/api/anywhere/integrations/linear/ws-acme' && init?.method === 'DELETE') {
        return Promise.resolve(jsonResponse(deleteAnswer.status, deleteAnswer.body));
      }
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function fakeTab() {
    return { opener: {} as unknown, location: { href: 'about:blank' }, close: vi.fn() };
  }

  it('opens a blank tab before the POST and points it at the install URL', async () => {
    const user = userEvent.setup();
    const tab = fakeTab();
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    renderPanel();
    await screen.findByText('Acme');

    await user.click(screen.getByRole('button', { name: 'Install Linear' }));

    await waitFor(() => expect(tab.location.href).toBe(INSTALL_URL));
    expect(open).toHaveBeenCalledWith('about:blank', '_blank');
    const post = methodCalls('POST')[0];
    expect(post?.[0]).toBe('/api/anywhere/integrations/install');
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({ provider: 'linear' });
    const postIndex = fetchMock.mock.calls.indexOf(post!);
    expect(open.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[postIndex]!);
    expect(tab.opener).toBeNull();
    expect(screen.queryByRole('link', { name: 'Continue to Linear' })).toBeNull();
  });

  it('shows a Continue to Linear link when the browser blocks the tab', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'open').mockReturnValue(null);
    renderPanel();
    await screen.findByText('Acme');

    await user.click(screen.getByRole('button', { name: 'Install Linear' }));

    const link = await screen.findByRole('link', { name: 'Continue to Linear' });
    expect(link).toHaveAttribute('href', INSTALL_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('closes the tab and toasts the error without the URL when the POST fails', async () => {
    const user = userEvent.setup();
    const tab = fakeTab();
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    installAnswer = { status: 503, body: { error: 'Sign in with pan account login', code: 'offline' } };
    renderPanel();
    await screen.findByText('Acme');

    await user.click(screen.getByRole('button', { name: 'Install Linear' }));

    await waitFor(() => expect(tab.close).toHaveBeenCalledTimes(1));
    expect(toastError).toHaveBeenCalledWith('Sign in with pan account login');
    expect(tab.location.href).toBe('about:blank');
    for (const call of toastError.mock.calls) expect(String(call[0])).not.toContain('state=');
  });

  it('shows Reconnect only on an install that needs it, and it starts an install', async () => {
    const user = userEvent.setup();
    const tab = fakeTab();
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    renderPanel();
    await screen.findByText('Acme');

    expect(within(installRow('ws-acme')).queryByRole('button', { name: 'Reconnect' })).toBeNull();
    const reconnect = within(installRow('ws-beta')).getByRole('button', { name: 'Reconnect' });
    expect(reconnect).toHaveAttribute('title', "Reconnecting from this machine moves this installation's events to this machine.");

    await user.click(reconnect);

    await waitFor(() => expect(tab.location.href).toBe(INSTALL_URL));
    expect(methodCalls('POST')).toHaveLength(1);
  });

  it('sends DELETE only after the confirm, and the returned installs replace the rows', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('Acme');

    await user.click(within(installRow('ws-acme')).getByRole('button', { name: 'Uninstall' }));
    let dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Uninstall Overdeck from Acme?')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(methodCalls('DELETE')).toHaveLength(0);

    await user.click(within(installRow('ws-acme')).getByRole('button', { name: 'Uninstall' }));
    dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Uninstall' }));

    await waitFor(() => expect(screen.queryByText('Acme')).toBeNull());
    expect(methodCalls('DELETE')).toHaveLength(1);
    expect(screen.getByText('Beta')).toBeInTheDocument();
  });
});

describe('IntegrationsPanel with Slack (PAN-6603 WI-1)', () => {
  const INSTALL_URL = 'https://overdeck.ai/i/slack/install?state=acct.nonce-secret';
  const SLACK: IntegrationInstallRow = {
    ...ACTIVE,
    provider: 'slack',
    workspaceId: 'T0123ABCD',
    workspaceName: 'Acme Chat',
    installer: { id: 'U0INSTALL', name: 'Iris' },
    allowlist: [],
  };
  let installAnswer: { status: number; body: unknown };

  function show(view: IntegrationsResponse) {
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/anywhere/integrations' && !init?.method) return Promise.resolve(jsonResponse(200, view));
      if (url === '/api/anywhere/integrations/install') return Promise.resolve(jsonResponse(installAnswer.status, installAnswer.body));
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
  }

  const installBodies = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/install')).map(([, init]) => JSON.parse(String((init as RequestInit).body)) as unknown);
  const listReads = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/api/anywhere/integrations').length;

  beforeEach(() => {
    toastError.mockReset();
    installAnswer = { status: 200, body: { url: INSTALL_URL, expiresAt: Date.now() + 900_000 } };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('names the provider on every row and shows both lines', async () => {
    show(response({ installs: [ACTIVE, SLACK], delegation: { linear: false, slack: true } }));
    await screen.findByText('Acme Chat');
    expect(installRow('ws-acme')).toHaveTextContent('Linear · Events go to this machine');
    expect(installRow('T0123ABCD')).toHaveTextContent('Slack · Events go to this machine');
    expect(screen.getByTestId('integrations-delegation')).toBeInTheDocument();
    // Channel defaults are for Slack only.
    expect(within(installRow('T0123ABCD')).getByRole('button', { name: 'Channel defaults' })).toBeInTheDocument();
    expect(within(installRow('ws-acme')).queryByRole('button', { name: 'Channel defaults' })).toBeNull();
    expect(screen.getByTestId('integrations-slack-delegation')).toHaveTextContent('Slack requests run on this machine.');
  });

  it('says how to turn Slack requests on, and hides the Linear line without a Linear install', async () => {
    show(response({ installs: [SLACK], delegation: { linear: false, slack: false } }));
    await screen.findByText('Acme Chat');
    expect(screen.getByTestId('integrations-slack-delegation')).toHaveTextContent(
      'Slack requests are off on this machine: they are recorded and nothing runs. Install Slack again from this machine, or set integrations.slack.delegation: true in ~/.overdeck/config.yaml.',
    );
    expect(screen.queryByTestId('integrations-delegation')).toBeNull();
  });

  it('shows no Slack line when the events go to another machine', async () => {
    show(response({ installs: [{ ...SLACK, target: { thisMachine: false, label: 'laptop' } }] }));
    await screen.findByText('Acme Chat');
    expect(screen.queryByTestId('integrations-slack-delegation')).toBeNull();
  });

  it('names the workspaces that were connected without reactions (PAN-8485)', async () => {
    const beta = { ...SLACK, workspaceId: 'T2', workspaceName: 'Beta Chat' };
    show(response({ installs: [ACTIVE, SLACK, beta], slackWithoutReactions: ['T2'] }));
    expect(await screen.findByTestId('integrations-slack-reactions')).toHaveTextContent('To see 👀 and 👍 on your messages in Beta Chat, press Install Slack again.');
  });

  it.each([undefined, []])('has no sentence on reactions when the server names no workspace (%j)', async (slackWithoutReactions) => {
    show(response({ installs: [SLACK], slackWithoutReactions }));
    await screen.findByText('Acme Chat');
    expect(screen.queryByTestId('integrations-slack-reactions')).toBeNull();
  });

  it('keeps the Linear rows as they were for an account with only Linear', async () => {
    show(response());
    await screen.findByText('Acme');
    expect(installRow('ws-acme')).not.toHaveTextContent('Linear ·');
    expect(screen.queryByTestId('integrations-slack-delegation')).toBeNull();
    expect(screen.getByRole('button', { name: 'Install Linear' })).not.toHaveAttribute('title');
  });

  it('Install Slack starts a slack install, reads the list again and offers Continue to Slack', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    show(response({ installs: [], delegation: { linear: false, slack: false } }));
    const button = await screen.findByRole('button', { name: 'Install Slack' });
    await screen.findByText('No Linear or Slack workspace has installed Overdeck yet, and no Google Chat is connected.');
    expect(button).toHaveAttribute('title', 'Also turns on Slack requests on this machine: people on the allowlist can then start agents here.');
    const before = listReads();

    await userEvent.click(button);

    expect(await screen.findByRole('link', { name: 'Continue to Slack' })).toHaveAttribute('href', INSTALL_URL);
    expect(installBodies()).toEqual([{ provider: 'slack' }]);
    await waitFor(() => expect(listReads()).toBe(before + 1));
  });

  it('shows in a toast that overdeck.ai does not offer Slack yet', async () => {
    const close = vi.fn();
    vi.spyOn(window, 'open').mockReturnValue({ close, location: {} } as unknown as Window);
    installAnswer = { status: 503, body: { error: 'overdeck.ai does not offer the Slack app yet', code: 'integration_not_configured' } };
    show(response());
    await userEvent.click(await screen.findByRole('button', { name: 'Install Slack' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('overdeck.ai does not offer the Slack app yet'));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('Reconnect on a Slack row starts a slack install, and Uninstall says what it does in Slack', async () => {
    const tab = { opener: {} as unknown, location: { href: 'about:blank' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    show(response({ installs: [ACTIVE, { ...SLACK, status: 'reconnect' }] }));
    await screen.findByText('Acme Chat');
    const row = within(installRow('T0123ABCD'));
    const reconnect = row.getByRole('button', { name: 'Reconnect' });
    expect(reconnect).toHaveAttribute(
      'title',
      "Reconnecting from this machine moves this installation's events to this machine. It also turns on Slack requests on this machine.",
    );

    await userEvent.click(reconnect);
    await waitFor(() => expect(tab.location.href).toBe(INSTALL_URL));
    expect(installBodies()).toEqual([{ provider: 'slack' }]);

    await userEvent.click(row.getByRole('button', { name: 'Uninstall' }));
    expect(within(await screen.findByRole('alertdialog')).getByText(
      'Overdeck leaves this Slack workspace and deletes this installation, its allowlist and any held events. People can no longer ask Overdeck for work there.',
    )).toBeInTheDocument();
  });
});

describe('IntegrationsPanel with Google Chat (PAN-7720 WI-2)', () => {
  const INSTALL_URL = 'https://overdeck.ai/i/google-chat/install?state=acct.nonce-secret';
  const ADA: IntegrationInstallRow = {
    ...ACTIVE,
    provider: 'google-chat',
    workspaceId: '1001',
    workspaceName: 'Ada Lovelace',
    installer: { id: '1001', name: 'Ada Lovelace' },
    allowlist: [{ id: '1002', name: 'Bo' }],
  };
  let installAnswer: { status: number; body: unknown };

  function show(view: IntegrationsResponse) {
    fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      if (url === '/api/anywhere/integrations' && !init?.method) return Promise.resolve(jsonResponse(200, view));
      if (url === '/api/anywhere/integrations/install') return Promise.resolve(jsonResponse(installAnswer.status, installAnswer.body));
      if (url === '/api/anywhere/integrations/google-chat/1001' && init?.method === 'DELETE') return Promise.resolve(jsonResponse(200, { installs: [ACTIVE] }));
      return Promise.resolve(jsonResponse(404, { error: 'not found' }));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
  }

  const calls = (method: string) => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === method);

  beforeEach(() => {
    toastError.mockReset();
    installAnswer = { status: 200, body: { url: INSTALL_URL, expiresAt: Date.now() + 900_000 } };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the Google name, the connected person and the on line beside a Linear install', async () => {
    show(response({ installs: [ACTIVE, ADA], delegation: { linear: false, slack: false, googleChat: true } }));
    await screen.findByText('Ada Lovelace');
    const row = installRow('1001');
    expect(row).toHaveTextContent('Google Chat · Events go to this machine · Connected');
    expect(row).toHaveTextContent('· Ada Lovelace (always allowed)');
    expect(row).toHaveTextContent('Ada Lovelace (connected, always allowed)');
    expect(row).toHaveTextContent('1 of 200 people besides the connected person');
    expect(row).not.toHaveTextContent(/install/i);
    expect(within(row).queryByRole('button', { name: 'Channel defaults' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Space defaults' })).toEqual([within(row).getByRole('button', { name: 'Space defaults' })]);
    expect(installRow('ws-acme')).toHaveTextContent('Linear · Events go to this machine · Installed');
    expect(screen.getByTestId('integrations-delegation')).toBeInTheDocument();
    expect(screen.getByTestId('integrations-google-chat-delegation')).toHaveTextContent('Google Chat requests run on this machine.');
    expect(screen.queryByTestId('integrations-slack-delegation')).toBeNull();
  });

  // A server older than PAN-7720 sends no `googleChat` key.
  it.each([{ linear: false, slack: false, googleChat: false }, { linear: false }])('says how to turn Google Chat requests on, and hides the Linear line (%j)', async (delegation) => {
    show(response({ installs: [ADA], delegation }));
    await screen.findByText('Ada Lovelace');
    expect(screen.getByTestId('integrations-google-chat-delegation')).toHaveTextContent(
      'Google Chat requests are off on this machine: they are recorded and nothing runs. Connect Google Chat again from this machine, or set integrations.google_chat.delegation: true in ~/.overdeck/config.yaml.',
    );
    expect(screen.queryByTestId('integrations-delegation')).toBeNull();
  });

  it('shows no Google Chat line when the messages go to another machine', async () => {
    show(response({ installs: [{ ...ADA, target: { thisMachine: false, label: 'laptop' } }] }));
    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    expect(installRow('1001')).toHaveTextContent('Google Chat · Events go to laptop');
    expect(screen.queryByTestId('integrations-google-chat-delegation')).toBeNull();
  });

  it('Connect Google Chat opens the link, and the list is read again', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    show(response({ installs: [] }));
    const button = await screen.findByRole('button', { name: 'Connect Google Chat' });
    expect(button).toHaveAttribute('title', 'Also turns on Google Chat requests on this machine: people on the allowlist can then start agents here.');
    await screen.findByText(/no Google Chat is connected/);
    const reads = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/api/anywhere/integrations').length;
    const before = reads();

    await userEvent.click(button);

    expect(await screen.findByRole('link', { name: 'Continue to Google Chat' })).toHaveAttribute('href', INSTALL_URL);
    expect(calls('POST').map(([, init]) => JSON.parse(String((init as RequestInit).body)) as unknown)).toEqual([{ provider: 'google-chat' }]);
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it('shows in a toast that overdeck.ai does not offer Google Chat yet, and closes the tab', async () => {
    const close = vi.fn();
    vi.spyOn(window, 'open').mockReturnValue({ close, location: {} } as unknown as Window);
    installAnswer = { status: 503, body: { error: 'overdeck.ai does not offer the Google Chat app yet', code: 'integration_not_configured' } };
    show(response());
    await userEvent.click(await screen.findByRole('button', { name: 'Connect Google Chat' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('overdeck.ai does not offer the Google Chat app yet'));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('Reconnect starts a Google Chat connect', async () => {
    const tab = { opener: {} as unknown, location: { href: 'about:blank' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    show(response({ installs: [{ ...ADA, status: 'reconnect' }] }));
    await screen.findByText('Ada Lovelace');
    const reconnect = within(installRow('1001')).getByRole('button', { name: 'Reconnect' });
    expect(reconnect).toHaveAttribute(
      'title',
      "Reconnecting from this machine moves this installation's events to this machine. It also turns on Google Chat requests on this machine.",
    );
    await userEvent.click(reconnect);
    await waitFor(() => expect(tab.location.href).toBe(INSTALL_URL));
  });

  it('Disconnect asks first, says what stays, and sends one DELETE', async () => {
    show(response({ installs: [ACTIVE, ADA] }));
    await screen.findByText('Ada Lovelace');
    await userEvent.click(within(installRow('1001')).getByRole('button', { name: 'Disconnect' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText('Disconnect Google Chat for Ada Lovelace?')).toBeInTheDocument();
    expect(dialog.getByText(
      'Overdeck deletes this connection, its allowlist, its list of spaces and any held messages. The Overdeck app stays in your Google Chat spaces until somebody removes it there.',
    )).toBeInTheDocument();
    expect(calls('DELETE')).toHaveLength(0);

    await userEvent.click(dialog.getByRole('button', { name: 'Disconnect' }));

    await waitFor(() => expect(screen.queryByText('Ada Lovelace')).toBeNull());
    expect(calls('DELETE').map(([url]) => url)).toEqual(['/api/anywhere/integrations/google-chat/1001']);
  });
});

describe('the add-people target (PAN-7895)', () => {
  const UNKNOWN = 'This link is for a connection that this account does not have any more.';
  const GOOGLE: IntegrationInstallRow = { ...ACTIVE, provider: 'google-chat', workspaceId: '1001', workspaceName: 'Ada Lovelace' };
  const SLACK: IntegrationInstallRow = { ...ACTIVE, provider: 'slack', workspaceId: '1001', workspaceName: 'Same id' };

  beforeEach(() => {
    fetchMock = vi.fn((input: string | URL | Request) => Promise.resolve(input.toString() === '/api/anywhere/integrations'
      ? jsonResponse(200, response({ installs: [SLACK, GOOGLE] }))
      : jsonResponse(200, { members: [{ id: '1002', name: 'Bo', displayName: 'Bo' }], truncated: false, place: { id: 'AAAA', name: 'Team' } })));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    useAddPeopleStore.setState({ target: null });
    vi.unstubAllGlobals();
  });

  it('opens the picker of that connection only', async () => {
    useAddPeopleStore.setState({ target: { provider: 'google-chat', workspaceId: '1001', place: 'AAAA' } });
    renderPanel();
    expect(await screen.findByRole('heading', { name: 'People of “Team”' })).toBeInTheDocument();
    expect(screen.getAllByTestId('integration-member-picker')).toHaveLength(1);
    expect(screen.getByText('Ada Lovelace').closest('li')).toContainElement(screen.getByTestId('integration-member-picker'));
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });

  it('says that the account does not have the connection, and opens no picker', async () => {
    useAddPeopleStore.setState({ target: { provider: 'google-chat', workspaceId: '9', place: 'AAAA' } });
    renderPanel();
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
    expect(screen.queryByTestId('integration-member-picker')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    expect(useAddPeopleStore.getState().target).toBeNull();
  });

  it('does not say so while the installs could not be read', async () => {
    useAddPeopleStore.setState({ target: { provider: 'google-chat', workspaceId: '9', place: 'AAAA' } });
    answerGet(200, response({ installs: null, installsError: { code: 'offline', message: 'overdeck.ai is offline' } }));
    renderPanel();
    expect(await screen.findByText('overdeck.ai is offline')).toBeInTheDocument();
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });
});

describe('questions in shared places (PAN-8481)', () => {
  const LABEL = 'Show questions for me in shared chats and issues';
  const OFF = 'Off: questions of your agents come to you in Overdeck, on your phone and in your private chat with the bot. Others see one sentence when an answer takes more than 4 hours.';
  const ON = 'Questions of work from a chat or an issue are posted there, where others can read them. Only you can answer.';
  let saves: unknown[];
  let answer: () => Response;

  function serve(list: IntegrationsResponse) {
    saves = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (input.toString() !== '/api/anywhere/integrations/questions') return jsonResponse(200, list);
      saves.push([init?.method, JSON.parse(String(init?.body))]);
      return answer();
    }));
  }
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is off above the connections, and a click saves it', async () => {
    answer = () => jsonResponse(200, { questionsInSharedPlaces: true });
    serve(response({ questionsInSharedPlaces: false }));
    renderPanel();
    const toggle = await screen.findByRole('switch', { name: LABEL });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(OFF)).toBeInTheDocument();
    expect(toggle.compareDocumentPosition(installRow('ws-acme')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await userEvent.click(toggle);
    expect(await screen.findByText(ON)).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(saves).toEqual([['POST', { inSharedPlaces: true }]]);
  });

  it.each([
    ['the server refuses it', () => jsonResponse(422, { error: 'config.yaml does not load' }), 'Could not save: config.yaml does not load'],
    ['the server is gone', () => { throw new Error('Failed to fetch'); }, 'Could not save: Failed to fetch'],
  ])('shows the error and the earlier position when %s', async (_name, fails, text) => {
    answer = fails;
    serve(response({ questionsInSharedPlaces: false }));
    renderPanel();
    await userEvent.click(await screen.findByRole('switch', { name: LABEL }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.getByRole('switch', { name: LABEL })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(OFF)).toBeInTheDocument();
  });

  it('is absent with an older server', async () => {
    serve(response());
    renderPanel();
    await screen.findByText('Acme');
    expect(screen.queryByRole('switch', { name: LABEL })).toBeNull();
  });
});
