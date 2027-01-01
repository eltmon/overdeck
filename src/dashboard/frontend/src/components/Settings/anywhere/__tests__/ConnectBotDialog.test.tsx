import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildConnectorPairLink, parseConnectorPairLink } from '@overdeck/contracts';

import {
  ANYWHERE_MCP_RELAY_QUERY_KEY,
  ANYWHERE_PUBLIC_MCP_QUERY_KEY,
  ANYWHERE_STATUS_QUERY_KEY,
  type McpRelayStatus,
  type PublicMcpStatus,
} from '../anywhereApi';
import {
  BOT_TASKS_INSTRUCTIONS,
  BOT_TASKS_LEVEL_NOTE,
  BOT_TASK_SCHEDULE_PROMPT,
  BOT_TASK_SCHEDULE_UNVERIFIED,
  claudeAddConnectorLink,
  GROK_BOT_PUBLIC_LIVE_STATUS,
  HOSTED_APPS,
  type BotPlatform,
  type HostedApp,
} from '../botSnippets';
import { BotTasksSetup } from '../BotTasksSetup';
import { ConnectBotDialog } from '../ConnectBotDialog';

vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

const ENVIRONMENT = {
  descriptorVersion: 1,
  environmentId: '0f0e0d0c-0000-4000-8000-000000000000',
  label: 'desk',
  platform: { os: 'linux', arch: 'x64' },
  serverVersion: '0.60.1',
  npmVersion: '0.60.0',
  protocolVersion: 1,
  capabilities: {},
};

const PAIRING_STRING = buildConnectorPairLink({
  environmentId: '0f0e0d0c-0000-4000-8000-000000000000',
  machineKeyHex: '1'.repeat(64),
  code: `odp_${'2'.repeat(64)}`,
});

const TOKEN = 'odk_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd';

/** The `GET /api/mcp/public` body (PAN-4947). */
function publicMcpBody(enabled: boolean, mcpUrl: string | null): PublicMcpStatus {
  return { enabled, funnelCommands: [], funnelOffCommands: [], mcpUrl };
}

function statusBody(serveUrl: string | null) {
  return {
    machine: { environmentId: '0f0e0d0c-0000-4000-8000-000000000000', label: 'desk' },
    addresses: [],
    devices: { active: 0 },
    vault: { state: 'off', backend: null },
    problems: [],
    tailscale: { nextStep: 'none', serveUrl, magicDnsName: null },
    viewer: { kind: 'root-session' },
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

function mockServer(opts: { pairingStatus?: number; tokenStatus?: number; serveUrl?: string | null; relay?: McpRelayStatus } = {}) {
  const { pairingStatus = 200, tokenStatus = 200, serveUrl = null } = opts;
  fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = input.toString();
    if (url === '/api/mcp/relay' && opts.relay) return Promise.resolve(jsonResponse(200, opts.relay));
    if (url === '/api/environment') return Promise.resolve(jsonResponse(200, ENVIRONMENT));
    if (url === '/api/anywhere/status') return Promise.resolve(jsonResponse(200, statusBody(serveUrl)));
    if (url === '/api/connectors/pairing' && init?.method === 'POST') {
      return Promise.resolve(pairingStatus === 200
        ? jsonResponse(200, { pairingString: PAIRING_STRING, expiresAt: '2026-11-03T00:10:00Z' })
        : jsonResponse(403, { error: 'only the internal token or the root session can manage connectors' }));
    }
    if (url === '/api/access-tokens' && init?.method === 'POST') {
      const { name, scopes } = JSON.parse(String(init.body)) as { name: string; scopes: string[] };
      return Promise.resolve(tokenStatus === 200
        ? jsonResponse(200, { token: TOKEN, record: { id: 'tok-1', name, scopes } })
        : jsonResponse(403, { error: 'only the internal token or the root session can create access tokens' }));
    }
    return Promise.resolve(jsonResponse(404, { error: 'not found' }));
  });
  vi.stubGlobal('fetch', fetchMock);
}

function postedBody(path: string): { name: string; scopes: string[] } {
  const call = fetchMock.mock.calls.find(([input, init]) => input.toString() === path && (init as RequestInit | undefined)?.method === 'POST');
  return JSON.parse(String((call?.[1] as RequestInit).body)) as { name: string; scopes: string[] };
}

function postedTo(path: string): boolean {
  return fetchMock.mock.calls.some(([input, init]) => input.toString() === path && (init as RequestInit | undefined)?.method === 'POST');
}

async function renderDialog(
  opts: { serveUrl?: string | null; publicMcp?: PublicMcpStatus; clipboardRejects?: boolean; initialPlatform?: BotPlatform } = {},
) {
  const user = userEvent.setup();
  const writeText = opts.clipboardRejects
    ? vi.fn(async () => { throw new Error('clipboard refused'); })
    : vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if ('serveUrl' in opts) {
    // staleTime: Infinity keeps the mount-triggered background refetch from clobbering this with mockServer's default (null) response.
    queryClient.setQueryDefaults(ANYWHERE_STATUS_QUERY_KEY, { staleTime: Infinity });
    queryClient.setQueryData(ANYWHERE_STATUS_QUERY_KEY, statusBody(opts.serveUrl ?? null));
  }
  if (opts.publicMcp) {
    queryClient.setQueryDefaults(ANYWHERE_PUBLIC_MCP_QUERY_KEY, { staleTime: Infinity });
    queryClient.setQueryData(ANYWHERE_PUBLIC_MCP_QUERY_KEY, opts.publicMcp);
  }
  render(
    <QueryClientProvider client={queryClient}>
      <ConnectBotDialog open onClose={() => undefined} initialPlatform={opts.initialPlatform} />
    </QueryClientProvider>,
  );
  return { user, writeText, queryClient };
}

const RELAY_URL = 'https://abcdefghijk2.mcp.overdeck.ai/mcp';
const FUNNEL_URL = 'https://m.t.ts.net:8443/mcp';
const RELAY_LINE = 'This URL goes through the overdeck.ai relay. No Tailscale needed.';

/** The `GET /api/mcp/relay` body (PAN-5494). */
function relayBody(state: McpRelayStatus['state']): McpRelayStatus {
  return {
    enabled: true, hostname: 'abcdefghijk2.mcp.overdeck.ai', url: RELAY_URL, state, error: null,
    certificateExpiresAt: null, certificateRetryAt: null, ctAlert: null,
  };
}

/** Pick Grok Bot on Public MCP, wait until the relay query settled, then show the setup. */
async function showGrokPublicSetup(user: ReturnType<typeof userEvent.setup>, queryClient: QueryClient) {
  await user.click(screen.getByLabelText('Grok Bot'));
  await user.click(screen.getByLabelText('Public MCP'));
  await waitFor(() => {
    const status = queryClient.getQueryState(ANYWHERE_MCP_RELAY_QUERY_KEY)?.status;
    expect(status === 'success' || status === 'error').toBe(true);
  });
  await user.click(screen.getByRole('button', { name: 'Show setup' }));
  return (await screen.findByRole('list', { name: 'Grok Bot steps' })).textContent ?? '';
}

describe('ConnectBotDialog (PAN-4951 WI-3, WI-4)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the default scopes and the default Hermes name on the default form', async () => {
    mockServer();
    const { user } = await renderDialog();

    await user.click(screen.getByRole('button', { name: 'Copy for Hermes' }));
    await screen.findByLabelText('Message');

    const body = postedBody('/api/connectors/pairing');
    expect(body.scopes).toEqual(['read:state', 'read:conversations', 'tell']);
    expect(body.name).toBe('Hermes bot');
    expect(body.platform).toBe('hermes');
  });

  it('keeps focus inside the dialog once the output replaces the form (PAN-4756)', async () => {
    mockServer();
    const { user } = await renderDialog();

    await user.click(screen.getByRole('button', { name: 'Copy for Hermes' }));
    await screen.findByLabelText('Message');

    expect(document.querySelector('[data-component="modal"]')!.contains(document.activeElement)).toBe(true);
  });

  it('adds approve to the body once it is ticked', async () => {
    mockServer();
    const { user } = await renderDialog();

    await user.click(screen.getByLabelText('Approve', { exact: false }));
    await user.click(screen.getByRole('button', { name: 'Copy for Hermes' }));
    await screen.findByLabelText('Message');

    expect(postedBody('/api/connectors/pairing').scopes).toContain('approve');
  });

  it('renders read:state as checked and disabled, and unticking tell removes it from the body', async () => {
    mockServer();
    const { user } = await renderDialog();

    expect(screen.getByLabelText('Read state (always on)')).toBeChecked();
    expect(screen.getByLabelText('Read state (always on)')).toBeDisabled();

    await user.click(screen.getByLabelText('Send messages'));
    await user.click(screen.getByRole('button', { name: 'Copy for Hermes' }));
    await screen.findByLabelText('Message');

    expect(postedBody('/api/connectors/pairing').scopes).not.toContain('tell');
  });

  it('renders a parseable pairing string and the connector pair command with the server version, inside "Set up by hand instead"', async () => {
    mockServer();
    const { user } = await renderDialog();

    await user.click(screen.getByRole('button', { name: 'Copy for Hermes' }));
    await screen.findByLabelText('Message');
    await user.click(screen.getByText('Set up by hand instead'));

    const pairingField = await screen.findByLabelText('Pairing string');
    expect(parseConnectorPairLink((pairingField as HTMLInputElement).value)).not.toBeNull();

    await waitFor(() => {
      expect(String((screen.getByLabelText('Connector commands') as HTMLTextAreaElement).value))
        .toContain('npx -y @overdeck/core@0.60.0 mcp connector pair');
    });
  });

  it('explains a 403 from a browser that is not on this machine (connector)', async () => {
    mockServer({ pairingStatus: 403 });
    const { user } = await renderDialog();

    await user.click(screen.getByRole('button', { name: 'Copy for Hermes' }));

    expect(await screen.findByText('Only a browser on this machine can connect bots.')).toBeInTheDocument();
  });

  it('copies the connect message to the clipboard and shows "Copied — paste it into Hermes." (PAN-5070 W-9)', async () => {
    mockServer();
    const { user, writeText } = await renderDialog();

    await user.click(screen.getByRole('button', { name: 'Copy for Hermes' }));
    await screen.findByLabelText('Message');

    expect(postedBody('/api/connectors/pairing').platform).toBe('hermes');
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = String(writeText.mock.calls[0]![0]);
    expect(copiedText).toContain("mcp connector connect '");
    expect(copiedText).toContain('--platform hermes');
    expect(copiedText).toContain('npx -y @overdeck/core@0.60.0 mcp connector connect');
    expect(copiedText).not.toContain('ETARGET');
    expect(screen.getByText('Copied — paste it into Hermes.')).toBeInTheDocument();

    const messageField = screen.getByLabelText('Message');
    expect(String((messageField as HTMLTextAreaElement).value)).toBe(copiedText);
  });

  it('shows the fallback sentence and the same message text when the clipboard write rejects', async () => {
    mockServer();
    const { user } = await renderDialog({ clipboardRejects: true });

    await user.click(screen.getByRole('button', { name: 'Copy for Hermes' }));
    const messageField = await screen.findByLabelText('Message');

    expect(screen.getByText('Could not copy automatically. Copy the message below.')).toBeInTheDocument();
    expect(String((messageField as HTMLTextAreaElement).value)).toContain("mcp connector connect '");
  });

  it('defaults Grok Build to the This computer reach and sends the default scopes to /api/access-tokens', async () => {
    mockServer();
    const { user } = await renderDialog();

    await user.click(screen.getByLabelText('Grok Build'));
    expect(screen.getByLabelText('This computer')).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Create token' }));
    await screen.findByLabelText('Token setup');

    expect(postedBody('/api/access-tokens').scopes).toEqual(['read:state', 'read:conversations', 'tell']);
    expect(postedBody('/api/access-tokens').name).toBe('Grok Build bot');
  });

  it('shows the token once in Token setup, and keeps it out of the config snippet', async () => {
    mockServer();
    const { user } = await renderDialog();

    await user.click(screen.getByLabelText('Grok Build'));
    await user.click(screen.getByRole('button', { name: 'Create token' }));

    const setupField = await screen.findByLabelText('Token setup');
    expect(String((setupField as HTMLTextAreaElement).value)).toContain(TOKEN);

    const configField = screen.getByLabelText('Grok Build config');
    expect(String((configField as HTMLTextAreaElement).value)).not.toMatch(/od[krl]_/);
  });

  it('renders the Tailscale serve URL in the Hermes config when Tailscale is set up', async () => {
    mockServer();
    const { user } = await renderDialog({ serveUrl: 'https://box.tail1.ts.net' });

    await user.click(screen.getByLabelText('Tailscale'));
    await user.click(screen.getByRole('button', { name: 'Create token' }));

    const configField = await screen.findByLabelText('Hermes config');
    expect(String((configField as HTMLTextAreaElement).value)).toContain('url: "https://box.tail1.ts.net/mcp"');
    expect(screen.queryByText(/Tailscale Serve is not set up/)).not.toBeInTheDocument();
  });

  it('renders the placeholder and the D-10 note when Tailscale is not set up', async () => {
    mockServer();
    const { user } = await renderDialog({ serveUrl: null });

    await user.click(screen.getByLabelText('Tailscale'));
    await user.click(screen.getByRole('button', { name: 'Create token' }));

    const configField = await screen.findByLabelText('Hermes config');
    expect(String((configField as HTMLTextAreaElement).value)).toContain('url: "https://YOUR-MACHINE.YOUR-TAILNET.ts.net/mcp"');
    expect(screen.getByText(/Tailscale Serve is not set up on this machine yet/)).toBeInTheDocument();
  });

  it('opens on Hermes with no initial platform (PAN-5801)', async () => {
    mockServer();
    await renderDialog();

    expect(screen.getByLabelText('Hermes')).toBeChecked();
    expect(screen.getByLabelText('Overdeck connector')).toBeChecked();
    expect(screen.getByLabelText('Name')).toHaveValue('Hermes bot');
  });

  it.each([
    { initialPlatform: 'grok-bot' as const, label: 'Grok Bot', reach: 'Public MCP', name: 'Grok Bot' },
    { initialPlatform: 'grok-build' as const, label: 'Grok Build', reach: 'This computer', name: 'Grok Build bot' },
  ])('opens on $label with its first reach and default name when initialPlatform is $initialPlatform (PAN-5801)', async (row) => {
    mockServer();
    await renderDialog({ initialPlatform: row.initialPlatform, publicMcp: publicMcpBody(false, null) });

    expect(screen.getByLabelText(row.label)).toBeChecked();
    expect(screen.getByLabelText(row.reach)).toBeChecked();
    expect(screen.getByLabelText('Name')).toHaveValue(row.name);
  });

  it('offers Public MCP first for Grok Bot and says it was verified live (PAN-5486, PAN-6236)', async () => {
    mockServer();
    const { user } = await renderDialog({ publicMcp: publicMcpBody(false, null) });

    await user.click(screen.getByLabelText('Grok Bot'));

    expect(screen.getByLabelText('Public MCP')).toBeChecked();
    expect(screen.getByLabelText('Overdeck connector')).toBeInTheDocument();
    expect(screen.getByText(GROK_BOT_PUBLIC_LIVE_STATUS)).toBeInTheDocument();
    expect(screen.queryByText(/has not been verified live/)).not.toBeInTheDocument();
  });

  it('renders the OAuth approval note for Grok Bot on Public MCP and warns on the connector reach', async () => {
    mockServer();
    const { user } = await renderDialog({ publicMcp: publicMcpBody(true, 'https://box.tail1.ts.net:8443/mcp') });

    await user.click(screen.getByLabelText('Grok Bot'));
    expect(screen.getByText(/You choose the access level when you approve the sign-in/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Send messages')).not.toBeInTheDocument();

    await user.click(screen.getByLabelText('Overdeck connector'));
    expect(screen.queryByText(/You choose the access level when you approve the sign-in/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Send messages')).toBeInTheDocument();
    expect(
      screen.getByText("Grok Bot's sandbox cannot run the connector (no WebRTC egress). Use Public MCP."),
    ).toBeInTheDocument();
  });

  it('renders "Public MCP is off" and sends no POST when the switch is off', async () => {
    mockServer();
    const { user } = await renderDialog({ publicMcp: publicMcpBody(false, null) });

    await user.click(screen.getByLabelText('Grok Bot'));
    await user.click(screen.getByLabelText('Public MCP'));

    expect(screen.getByText(/Public MCP is off/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show Public MCP settings' })).toBeInTheDocument();
    expect(postedTo('/api/access-tokens')).toBe(false);
    expect(postedTo('/api/connectors/pairing')).toBe(false);
  });

  it('reads a 404 from /api/mcp/public (an older server) as off (D-6)', async () => {
    mockServer();
    const { user } = await renderDialog();

    await user.click(screen.getByLabelText('Grok Bot'));
    await user.click(screen.getByLabelText('Public MCP'));

    expect(await screen.findByText(/Public MCP is off/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => input.toString() === '/api/mcp/public')).toBe(true);
    expect(screen.getByRole('button', { name: 'Show Public MCP settings' })).toBeInTheDocument();
    expect(postedTo('/api/access-tokens')).toBe(false);
    expect(postedTo('/api/connectors/pairing')).toBe(false);
  });

  it("puts the public URL in Grok Bot's steps, with no mcp.json (PAN-6236)", async () => {
    mockServer();
    const { user } = await renderDialog({
      publicMcp: publicMcpBody(true, 'https://box.tail1.ts.net:8443/mcp'),
    });

    await user.click(screen.getByLabelText('Grok Bot'));
    await user.click(screen.getByLabelText('Public MCP'));
    await user.click(screen.getByRole('button', { name: 'Show setup' }));

    const steps = await screen.findByRole('list', { name: 'Grok Bot steps' });
    expect(steps.textContent).toContain('Paste the address https://box.tail1.ts.net:8443/mcp.');
    expect(steps.textContent).toContain('Add a custom connector');
    expect(steps.textContent).toContain('Enter the name Overdeck and choose the type Remote HTTPS.');
    expect(screen.queryByLabelText('Grok Bot mcp.json')).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('mcpServers');
    expect(postedTo('/api/access-tokens')).toBe(false);
    expect(postedTo('/api/connectors/pairing')).toBe(false);
  });

  it("puts a typed name in Grok Bot's steps (PAN-6236, CodeRabbit)", async () => {
    mockServer();
    const { user } = await renderDialog({ publicMcp: publicMcpBody(true, 'https://box.tail1.ts.net:8443/mcp') });

    await user.click(screen.getByLabelText('Grok Bot'));
    await user.click(screen.getByLabelText('Public MCP'));
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Research');
    await user.click(screen.getByRole('button', { name: 'Show setup' }));

    const steps = await screen.findByRole('list', { name: 'Grok Bot steps' });
    expect(steps.textContent).toContain('Enter the name Research and choose the type Remote HTTPS.');
  });

  it('shows Grok Bot no steps while the public URL is unknown, so no placeholder reaches them (PAN-6236)', async () => {
    mockServer();
    const { user } = await renderDialog({ publicMcp: publicMcpBody(true, null) });

    await user.click(screen.getByLabelText('Grok Bot'));
    await user.click(screen.getByLabelText('Public MCP'));
    await user.click(screen.getByRole('button', { name: 'Show setup' }));

    expect(await screen.findByText('Tailscale is not set up, so the public URL is unknown.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Grok Bot steps' })).toBeNull();
  });

  it('offers the relay URL while the relay is online (PAN-5494)', async () => {
    mockServer({ relay: relayBody('online') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    const mcpJson = await showGrokPublicSetup(user, queryClient);
    expect(mcpJson).toContain(RELAY_URL);
    expect(mcpJson).not.toContain(FUNNEL_URL);
    expect(screen.getByText(RELAY_LINE)).toBeInTheDocument();
  });

  it('keeps the Funnel URL while the relay is still getting a certificate (PAN-5494)', async () => {
    mockServer({ relay: relayBody('certificate') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    const mcpJson = await showGrokPublicSetup(user, queryClient);
    expect(mcpJson).toContain(FUNNEL_URL);
    expect(mcpJson).not.toContain(RELAY_URL);
    expect(screen.queryByText(RELAY_LINE)).toBeNull();
  });

  it('keeps the Funnel URL when /api/mcp/relay answers 404 (an older server, PAN-5494)', async () => {
    mockServer();
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    const mcpJson = await showGrokPublicSetup(user, queryClient);
    expect(fetchMock.mock.calls.some(([input]) => input.toString() === '/api/mcp/relay')).toBe(true);
    expect(mcpJson).toContain(FUNNEL_URL);
    expect(screen.queryByText(RELAY_LINE)).toBeNull();
  });

  it('renders --level operate for the xAI API when operate is ticked', async () => {
    mockServer();
    const { user } = await renderDialog({
      publicMcp: publicMcpBody(true, 'https://box.tail1.ts.net:8443/mcp'),
    });

    await user.click(screen.getByLabelText('xAI API'));
    await user.click(screen.getByLabelText('Operate', { exact: false }));
    await user.click(screen.getByRole('button', { name: 'Show setup' }));

    const getToken = await screen.findByLabelText('Get a token');
    expect((getToken as HTMLInputElement).value).toContain('--level operate');
    expect(postedTo('/api/access-tokens')).toBe(false);
    expect(postedTo('/api/connectors/pairing')).toBe(false);
  });
});

describe('hosted apps (PAN-5954)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const HOSTED: ReadonlyArray<[HostedApp, string]> = [['chatgpt', 'ChatGPT'], ['claude', 'Claude'], ['other-mcp', 'Other MCP app']];

  it.each(HOSTED)('offers only Public MCP for %s, names it Overdeck, and shows the status and OAuth access sentences', async (app, label) => {
    mockServer();
    const { user } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await user.click(screen.getByLabelText(label));

    const reachRadios = document.querySelectorAll<HTMLInputElement>('input[name="connect-bot-reach"]');
    expect(reachRadios).toHaveLength(1);
    expect(screen.getByLabelText('Public MCP')).toBeChecked();
    expect(screen.getByLabelText('Name')).toHaveValue('Overdeck');
    expect(screen.getByText(HOSTED_APPS[app].liveStatus)).toBeInTheDocument();
    expect(screen.getByText('You choose the access level when you approve the sign-in in this dashboard.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Send messages')).not.toBeInTheDocument();
  });

  /** Pick a hosted app (its only reach is Public MCP), wait until the relay query settled, then show the setup. */
  async function showHostedSetup(user: ReturnType<typeof userEvent.setup>, queryClient: QueryClient, label: string) {
    await user.click(screen.getByLabelText(label));
    await waitFor(() => {
      const status = queryClient.getQueryState(ANYWHERE_MCP_RELAY_QUERY_KEY)?.status;
      expect(status === 'success' || status === 'error').toBe(true);
    });
    await user.click(screen.getByRole('button', { name: 'Show setup' }));
    await screen.findByRole('button', { name: 'Done' });
  }

  function stepsText(): string {
    return document.querySelector('[role="dialog"] ol')?.textContent ?? '';
  }

  function expectNoTokenOrGrokOutput() {
    expect(screen.queryByLabelText('Get a token')).toBeNull();
    expect(screen.queryByLabelText('xAI API example')).toBeNull();
    expect(screen.queryByRole('list', { name: 'Grok Bot steps' })).toBeNull();
  }

  it('shows the relay URL, the ChatGPT steps with the URL and name, and the vendor link while the relay is online', async () => {
    mockServer({ relay: relayBody('online') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showHostedSetup(user, queryClient, 'ChatGPT');

    expect(screen.getByLabelText('Public MCP URL')).toHaveValue(RELAY_URL);
    expect(stepsText()).toContain(RELAY_URL);
    expect(stepsText()).toContain('Overdeck');
    expect(screen.getByText(RELAY_LINE)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Steps from / })).toHaveAttribute('href', HOSTED_APPS.chatgpt.docsUrl);
    expect(screen.queryByRole('link', { name: 'Add to Claude' })).toBeNull();
    const icon = screen.getByRole('link', { name: 'Download icon' });
    expect(icon).toHaveAttribute('href', '/icons/overdeck-icon-256.png');
    expect(icon).toHaveAttribute('download');
    expectNoTokenOrGrokOutput();
  });

  it('keeps the Funnel URL for ChatGPT while the relay is still getting a certificate', async () => {
    mockServer({ relay: relayBody('certificate') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showHostedSetup(user, queryClient, 'ChatGPT');

    expect(screen.getByLabelText('Public MCP URL')).toHaveValue(FUNNEL_URL);
    expect(stepsText()).toContain(FUNNEL_URL);
    expect(screen.queryByText(RELAY_LINE)).toBeNull();
    expectNoTokenOrGrokOutput();
  });

  it('shows Claude no URL and no steps, only the relay remedy, while the relay is not online (port 443)', async () => {
    mockServer({ relay: relayBody('certificate') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showHostedSetup(user, queryClient, 'Claude');

    expect(screen.getByText(HOSTED_APPS.claude.liveStatus)).toBeInTheDocument();
    expect(screen.getByText(/Claude connects only on port 443/)).toBeInTheDocument();
    expect(screen.getByText('Turn on the overdeck.ai relay, then open Connect a bot again.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Public MCP URL')).toBeNull();
    expect(document.querySelector('[role="dialog"] ol')).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(FUNNEL_URL);
    expectNoTokenOrGrokOutput();
  });

  it('shows Claude the relay URL inside its steps while the relay is online', async () => {
    mockServer({ relay: relayBody('online') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showHostedSetup(user, queryClient, 'Claude');

    expect(screen.getByLabelText('Public MCP URL')).toHaveValue(RELAY_URL);
    expect(stepsText()).toContain(RELAY_URL);
    expect(stepsText()).not.toContain(FUNNEL_URL);
    expect(screen.getByText(RELAY_LINE)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Steps from / })).toHaveAttribute('href', HOSTED_APPS.claude.docsUrl);
  });

  it('offers Add to Claude above the Claude steps while the relay is online (PAN-6236 FR-1)', async () => {
    mockServer({ relay: relayBody('online') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showHostedSetup(user, queryClient, 'Claude');

    const link = screen.getByRole('link', { name: 'Add to Claude' });
    expect(link).toHaveAttribute('href', claudeAddConnectorLink({ url: RELAY_URL, name: 'Overdeck' }));
    expect(link).toHaveAttribute('target', '_blank');
    const steps = document.querySelector('[role="dialog"] ol');
    expect(steps).not.toBeNull();
    expect(link.compareDocumentPosition(steps!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Download icon' })).toBeNull();
  });

  it('shows no URL and no steps for Other MCP app while the public URL is unknown', async () => {
    mockServer();
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, null) });

    await showHostedSetup(user, queryClient, 'Other MCP app');

    expect(screen.getByText('Tailscale is not set up, so the public URL is unknown.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Public MCP URL')).toBeNull();
    expect(document.querySelector('[role="dialog"] ol')).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('YOUR-MACHINE');
    expect(screen.queryByRole('link', { name: /^Steps from / })).toBeNull();
    expectNoTokenOrGrokOutput();
  });

  it('renders "Public MCP is off" for ChatGPT and sends no POST when the switch is off', async () => {
    mockServer();
    const { user } = await renderDialog({ publicMcp: publicMcpBody(false, null) });

    await user.click(screen.getByLabelText('ChatGPT'));

    expect(screen.getByText(/Public MCP is off/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show Public MCP settings' })).toBeInTheDocument();
    expect(postedTo('/api/access-tokens')).toBe(false);
    expect(postedTo('/api/connectors/pairing')).toBe(false);
  });
});

describe('bot tasks setup (PAN-6366)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Pick a bot, wait until the relay query settled, then show the setup. */
  async function showSetup(user: ReturnType<typeof userEvent.setup>, queryClient: QueryClient, label: string) {
    await user.click(screen.getByLabelText(label));
    await waitFor(() => {
      const status = queryClient.getQueryState(ANYWHERE_MCP_RELAY_QUERY_KEY)?.status;
      expect(status === 'success' || status === 'error').toBe(true);
    });
    await user.click(screen.getByRole('button', { name: 'Show setup' }));
    await screen.findByRole('button', { name: 'Done' });
  }

  it('shows ChatGPT the task instructions, the Can message note and no schedule prompt while the relay is online', async () => {
    mockServer({ relay: relayBody('online') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showSetup(user, queryClient, 'ChatGPT');

    expect(screen.getByTestId('bot-tasks-setup')).toBeInTheDocument();
    expect(screen.getByLabelText('Task instructions')).toHaveValue(BOT_TASKS_INSTRUCTIONS);
    expect(screen.getByText(BOT_TASKS_LEVEL_NOTE)).toBeInTheDocument();
    expect(screen.getByText(BOT_TASK_SCHEDULE_UNVERIFIED)).toBeInTheDocument();
    expect(screen.queryByLabelText('Schedule prompt')).toBeNull();
  });

  it('shows Grok Bot the task setup after its steps when the public URL is known', async () => {
    mockServer();
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showGrokPublicSetup(user, queryClient);

    const steps = screen.getByRole('list', { name: 'Grok Bot steps' });
    const setup = screen.getByTestId('bot-tasks-setup');
    expect(steps.compareDocumentPosition(setup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByLabelText('Task instructions')).toHaveValue(BOT_TASKS_INSTRUCTIONS);
  });

  it('shows Grok Bot no task setup while the public URL is unknown', async () => {
    mockServer();
    const { user } = await renderDialog({ publicMcp: publicMcpBody(true, null) });

    await user.click(screen.getByLabelText('Grok Bot'));
    await user.click(screen.getByLabelText('Public MCP'));
    await user.click(screen.getByRole('button', { name: 'Show setup' }));

    expect(await screen.findByText('Tailscale is not set up, so the public URL is unknown.')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-tasks-setup')).toBeNull();
  });

  it('shows Claude no task setup while the relay is not online', async () => {
    mockServer({ relay: relayBody('certificate') });
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showSetup(user, queryClient, 'Claude');

    expect(screen.getByText('Turn on the overdeck.ai relay, then open Connect a bot again.')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-tasks-setup')).toBeNull();
  });

  it('shows the xAI API on Public MCP no task setup', async () => {
    mockServer();
    const { user, queryClient } = await renderDialog({ publicMcp: publicMcpBody(true, FUNNEL_URL) });

    await showSetup(user, queryClient, 'xAI API');

    expect(screen.getByLabelText('Get a token')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-tasks-setup')).toBeNull();
  });

  it('shows the schedule prompt and its live status when the platform has a verified schedule', () => {
    const liveStatus = 'Scheduled runs in ChatGPT were verified live to call Overdeck on 2026-12-12.';
    render(<BotTasksSetup platform="chatgpt" schedules={{ chatgpt: { prompt: BOT_TASK_SCHEDULE_PROMPT, liveStatus } }} />);

    expect(screen.getByLabelText('Schedule prompt')).toHaveValue(BOT_TASK_SCHEDULE_PROMPT);
    expect(screen.getByText(liveStatus)).toBeInTheDocument();
    expect(screen.queryByText(BOT_TASK_SCHEDULE_UNVERIFIED)).toBeNull();
  });
});
