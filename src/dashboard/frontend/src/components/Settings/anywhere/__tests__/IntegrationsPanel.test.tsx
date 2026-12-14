/**
 * PAN-6528 WI-7a: the Integrations panel's states, Refresh with `?fresh=1`, the install rows and
 * the recorded requests, against a mocked `fetch`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { DialogProvider } from '../../../DialogProvider';
import { IntegrationsPanel } from '../IntegrationsPanel';
import type { IntegrationInstallRow, IntegrationRequestRow, IntegrationsResponse } from '../integrationsApi';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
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

  it('shows the empty state', async () => {
    answerGet(200, response({ installs: [], requests: [] }));
    renderPanel();
    expect(await screen.findByText('No Linear workspace has installed Overdeck yet.')).toBeInTheDocument();
    expect(screen.getByText('No recorded requests.')).toBeInTheDocument();
  });

  it('shows the signed-out state', async () => {
    answerGet(200, response({ directory: { signedIn: false, state: 'off' }, installs: null, installsError: { code: 'offline', message: 'Sign in with pan account login' } }));
    renderPanel();
    expect(await screen.findByText('Sign in to overdeck.ai to install the Linear app: run pan account login.')).toBeInTheDocument();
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
    expect(screen.getByTestId('integrations-delegation')).toHaveTextContent('Delegation is off on this machine. Set integrations.linear.delegation: true');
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
