import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { DialogProvider } from '../../DialogProvider';
import type { AccountView } from '../../Settings/anywhere/accountApi';
import type { AnywhereStatus, McpRelayStatus, PublicMcpStatus } from '../../Settings/anywhere/anywhereApi';
import { BOT_PLATFORMS } from '../../Settings/anywhere/botSnippets';
import { parseBotsLink } from '../botModel';
import { _setBootBotsLinkForTests, BotsPage, FORBIDDEN_NOTICE, UNKNOWN_LINK_NOTICE } from '../BotsPage';
import { BOTS_HINT_SEEN_KEY } from '../botsHint';
import { _resetBotsFlowStoreForTests, useBotsFlowStore } from '../botsFlowStore';

const ACCOUNT: AccountView = {
  signedIn: true,
  githubLogin: 'someone',
  manageUrl: 'https://account.overdeck.ai/account',
  plan: 'tester',
  relayIncluded: true,
  lapsedAt: null,
  tokenRejected: false,
  relay: null,
  canSignIn: true,
  accountError: null,
  signIn: { state: 'idle', authorizeUrl: null, message: null },
};
const STATUS: AnywhereStatus = {
  machine: null,
  addresses: [],
  devices: { active: 0 },
  vault: { state: 'ready', backend: null },
  problems: [],
  tailscale: { nextStep: 'serve', serveUrl: null, magicDnsName: null },
  viewer: { kind: 'root-session' },
  directory: { state: 'online', plan: 'tester', url: null, refusal: null },
  relay: { using: false, bytesUsed: 0, capBytes: 1, stopped: false },
};
const PUBLIC_OFF: PublicMcpStatus = { enabled: false, funnelCommands: [], funnelOffCommands: [], mcpUrl: null };
const RELAY_OFF: McpRelayStatus = {
  enabled: false,
  hostname: null,
  url: null,
  state: 'off',
  error: null,
  certificateExpiresAt: null,
  certificateRetryAt: null,
  ctAlert: null,
  shared: false,
  sharedAvailable: false,
  sharedUrl: 'https://mcp.overdeck.ai/mcp',
  sharedAutoApprove: null,
};
const ENVIRONMENT = { descriptorVersion: 1, environmentId: 'env', label: 'desk', serverVersion: '0.104.1', npmVersion: '0.104.0', platform: { os: 'linux', arch: 'x64' }, protocolVersion: 1, capabilities: {} };

interface Machine {
  account?: AccountView | Promise<AccountView>;
  publicMcp?: PublicMcpStatus;
  relay?: McpRelayStatus;
  status?: AnywhereStatus;
  connectorsStatus?: number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(machine: Machine = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') return json({ error: 'unexpected write' }, 500);
    switch (url) {
      case '/api/account':
        return json(await (machine.account ?? ACCOUNT));
      case '/api/anywhere/status':
        return json(machine.status ?? STATUS);
      case '/api/mcp/public':
        return json(machine.publicMcp ?? PUBLIC_OFF);
      case '/api/mcp/relay':
        return json(machine.relay ?? RELAY_OFF);
      case '/api/environment':
        return json(ENVIRONMENT);
      case '/api/connectors':
        return machine.connectorsStatus === 403 ? json({ error: 'root only' }, 403) : json({ connectors: [], requests: [] });
      case '/api/mcp-oauth/sign-ins':
        return json({ signIns: [] });
      case '/api/mcp-oauth/approvals':
        return json({ approvals: [] });
      case '/api/connectors/access-requests':
        return json({ requests: [] });
      default:
        return json({ error: `no route ${url}` }, 404);
    }
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <BotsPage />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

function arriveWith(search: string) {
  window.history.replaceState(null, '', `/bots${search}`);
  _setBootBotsLinkForTests(parseBotsLink(search));
}

function writes(fetchMock: ReturnType<typeof stubFetch>) {
  return fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET').map(([url]) => String(url));
}

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

beforeEach(() => {
  _resetBotsFlowStoreForTests();
  arriveWith('');
  window.localStorage.removeItem(BOTS_HINT_SEEN_KEY);
});

afterEach(() => {
  _resetBotsFlowStoreForTests();
  vi.unstubAllGlobals();
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else delete (navigator as { clipboard?: unknown }).clipboard;
  window.history.replaceState(null, '', '/');
});

describe('BotsPage', () => {
  it('renders the eight rows in BOT_PLATFORMS order and marks the hint seen', async () => {
    stubFetch();
    renderPage();
    expect(screen.getByRole('heading', { level: 2, name: 'Connect a bot to this machine' })).toBeInTheDocument();
    const rows = Array.from(within(screen.getByRole('list', { name: 'Bots' })).getAllByRole('listitem')).map((row) => row.getAttribute('data-testid'));
    expect(rows).toEqual(BOT_PLATFORMS.map(({ id }) => `bot-row-${id}`));
    expect(rows[0]).toBe('bot-row-hermes');
    expect(rows[7]).toBe('bot-row-other-mcp');
    expect(window.localStorage.getItem(BOTS_HINT_SEEN_KEY)).toBe('1');
    expect(screen.getByRole('link', { name: 'botstogether.overdeck.ai' })).toHaveAttribute('href', 'https://botstogether.overdeck.ai');
    await screen.findByText('Signed in to overdeck.ai');
  });

  it('?connect=hermes copies the prompt (or says it could not) and strips the parameter', async () => {
    stubFetch();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(() => Promise.reject(new Error('no gesture'))) }, configurable: true });
    arriveWith('?connect=hermes&tab=x');
    renderPage();

    const row = await screen.findByTestId('bot-row-hermes');
    expect(await within(row).findByText('Could not copy automatically. Use Copy.')).toBeInTheDocument();
    expect(within(row).getByRole('region', { name: 'Prompt for Hermes' })).toHaveTextContent("mcp connector connect --name 'Hermes bot' --platform hermes");
    expect(window.location.search).not.toContain('connect');
    expect(window.location.search).toBe('?tab=x');
  });

  it('copies the published version, not the server version, into the prompt (PAN-8413)', async () => {
    stubFetch();
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    arriveWith('?connect=hermes');
    renderPage();

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = writeText.mock.calls[0]![0];
    expect(copied).toContain('npx -y @overdeck/core@0.104.0 mcp connector connect');
    expect(copied).not.toContain('0.104.1');
    expect(copied).not.toContain('ETARGET');
  });

  it('?connect=claude with the address off opens the consent dialog and turns nothing on', async () => {
    const fetchMock = stubFetch();
    arriveWith('?connect=claude');
    renderPage();
    expect(await screen.findByRole('dialog', { name: 'Connect Claude' })).toBeInTheDocument();
    expect(writes(fetchMock)).toEqual([]);
    expect(useBotsFlowStore.getState().flows.claude).toBeUndefined();
  });

  it('?connect=nope shows the notice and starts nothing', async () => {
    stubFetch();
    arriveWith('?connect=nope');
    renderPage();
    expect(await screen.findByText(UNKNOWN_LINK_NOTICE)).toBeInTheDocument();
    await screen.findByText('Signed in to overdeck.ai');
    expect(useBotsFlowStore.getState().flows).toEqual({});
    expect(useBotsFlowStore.getState().dialog).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('waits for the machine queries before a link starts anything', async () => {
    let releaseAccount: (view: AccountView) => void = () => {};
    stubFetch({ account: new Promise<AccountView>((resolve) => (releaseAccount = resolve)) });
    arriveWith('?connect=chatgpt');
    renderPage();

    await screen.findByText('Public address off');
    expect(useBotsFlowStore.getState().dialog).toBeNull();

    releaseAccount(ACCOUNT);
    await waitFor(() => expect(useBotsFlowStore.getState().dialog).toEqual({ platform: 'chatgpt', kind: 'consent' }));
  });

  it('signed out with a Funnel address on shows exactly one coloured dot, the sign-in need', async () => {
    stubFetch({
      account: { ...ACCOUNT, signedIn: false, manageUrl: null },
      publicMcp: { ...PUBLIC_OFF, enabled: true, mcpUrl: 'https://desk.tail1.ts.net:8443/mcp' },
    });
    renderPage();
    await screen.findByText('Not signed in to overdeck.ai');
    await screen.findByText('desk.tail1.ts.net:8443');
    const coloured = screen.getAllByTestId('bots-status-dot').filter((dot) => dot.getAttribute('data-tone') !== 'neutral');
    expect(coloured.map((dot) => dot.getAttribute('data-tone'))).toEqual(['need']);
    expect(within(screen.getByTestId('bots-status-signin')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('names the missing relay add-on and links the plans (PAN-8156)', async () => {
    stubFetch({ status: { ...STATUS, directory: { state: 'online', plan: 'free', url: null, refusal: null }, relay: null } });
    renderPage();
    const item = await screen.findByTestId('bots-status-addon');
    expect(item).toHaveTextContent('No relay add-on');
    expect(within(item).getByRole('link', { name: 'See the add-on' })).toHaveAttribute('href', 'https://account.overdeck.ai/account#plans');
  });

  it('a link starts nothing for a viewer the page calls forbidden', async () => {
    const fetchMock = stubFetch({ connectorsStatus: 403 });
    arriveWith('?connect=claude');
    renderPage();
    expect(await screen.findByText(FORBIDDEN_NOTICE)).toBeInTheDocument();
    await screen.findByText('Signed in to overdeck.ai');
    expect(useBotsFlowStore.getState().dialog).toBeNull();
    expect(useBotsFlowStore.getState().flows).toEqual({});
    expect(writes(fetchMock)).toEqual([]);
    expect(window.location.search).toBe('');
  });

  it('a 403 from /api/connectors shows the browser-only notice and no Connect buttons', async () => {
    stubFetch({ connectorsStatus: 403 });
    renderPage();
    expect(await screen.findByText(FORBIDDEN_NOTICE)).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: /^(Connect|Sign in to connect|Get an address) / })).toEqual([]);
  });
});

describe('BotsPage shared address (PAN-6240)', () => {
  const RELAY_ON: McpRelayStatus = {
    ...RELAY_OFF, enabled: true, hostname: 'abcdefghijk2.mcp.overdeck.ai', url: 'https://abcdefghijk2.mcp.overdeck.ai/mcp', state: 'online',
  };

  it('shows the shared-address switch and status item while the relay offers it', async () => {
    stubFetch({ relay: { ...RELAY_ON, sharedAvailable: true } });
    renderPage();
    expect(await screen.findByText('Reachable through mcp.overdeck.ai')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Reachable through mcp.overdeck.ai' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('bots-status-shared')).toHaveTextContent('Shared address off');
    expect(screen.getByText(/overdeck\.ai can read the MCP traffic that comes through that shared address/)).toBeInTheDocument();
  });

  it('shows neither while the relay is on without the shared address offered or saved', async () => {
    stubFetch({ relay: RELAY_ON });
    renderPage();
    expect(await screen.findByTestId('bots-status-address')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('bots-status-address')).toHaveTextContent('Public address on'));
    expect(screen.queryByText('Reachable through mcp.overdeck.ai')).toBeNull();
    expect(screen.queryByTestId('bots-status-shared')).toBeNull();
  });
});
