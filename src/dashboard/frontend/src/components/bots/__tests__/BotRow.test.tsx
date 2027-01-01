import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const api = vi.hoisted(() => ({
  decideConnectorAccessRequest: vi.fn(),
  removeConnector: vi.fn(),
  decideMcpSignIn: vi.fn(),
  revokeMcpSignIn: vi.fn(),
}));

vi.mock('../../Settings/anywhere/botsApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../Settings/anywhere/botsApi')>()),
  decideConnectorAccessRequest: api.decideConnectorAccessRequest,
  removeConnector: api.removeConnector,
}));

const taskApi = vi.hoisted(() => ({ sendBotTask: vi.fn(), loadBotTasks: vi.fn() }));

vi.mock('../botTasksApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../botTasksApi')>()),
  sendBotTask: taskApi.sendBotTask,
  loadBotTasks: taskApi.loadBotTasks,
}));

vi.mock('../../Settings/anywhere/anywhereApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../Settings/anywhere/anywhereApi')>()),
  decideMcpSignIn: api.decideMcpSignIn,
  revokeMcpSignIn: api.revokeMcpSignIn,
}));

import { DialogProvider } from '../../DialogProvider';
import type { McpSignIn, McpSignInApproval } from '../../Settings/anywhere/anywhereApi';
import type { ConnectorAccessRequestRow, ConnectorRow } from '../../Settings/anywhere/botsApi';
import {
  BOT_TASKS_INSTRUCTIONS,
  claudeAddConnectorLink,
  GROK_BOT_PUBLIC_LIVE_STATUS,
  type BotPlatform,
} from '../../Settings/anywhere/botSnippets';
import type { BotRowGroup } from '../botAttribution';
import type { BotTaskRow } from '../botTasksApi';
import type { MachineFacts } from '../botModel';
import { BotRow, type BotRowProps } from '../BotRow';
import { _resetBotsFlowStoreForTests, DENIED_ANNOUNCEMENT, MACHINE_AFTER, useBotsFlowStore, type Flow } from '../botsFlowStore';
import { MANAGED_BOT_AUTHORITY_QUERY_KEY } from '../managedBotAuthorityApi';

const FACTS: MachineFacts = { signedIn: true, canSignIn: true, manageUrl: null, relayAddon: 'yes', publicMcp: null, relay: null };
const EMPTY: BotRowGroup = { connections: [], pending: [] };
const SOON = new Date(Date.now() + 10 * 60_000).toISOString();

const accessRequest: ConnectorAccessRequestRow = {
  id: 'ab'.repeat(16),
  name: 'Hermes bot',
  platform: 'hermes',
  scopes: ['read:state', 'read:conversations', 'tell'],
  code: '123 456',
  createdAt: new Date().toISOString(),
  expiresAt: SOON,
};

const approval: McpSignInApproval = {
  id: 'approval-1',
  clientId: 'client-1',
  clientName: 'ChatGPT',
  redirectHost: 'chatgpt.com',
  requestedLevel: 'read',
  createdAt: new Date().toISOString(),
  expiresAt: SOON,
  ingress: null,
  clientIp: '127.0.0.1',
  fromThisMachine: true,
};

const connector: ConnectorRow = { id: 'conn-1', name: 'Hermes bot', scopes: ['read:state', 'read:conversations', 'tell'], createdAt: '2026-12-01T00:00:00Z', lastUsedAt: null };
const signIn: McpSignIn = {
  familyId: 'fam-1',
  clientId: 'client-1',
  clientName: 'ChatGPT',
  level: 'operate',
  scopes: ['read:state', 'read:conversations', 'tell', 'operate'],
  createdAt: '2026-12-01T00:00:00Z',
  lastUsedAt: null,
  accessExpiresAt: null,
  refreshExpiresAt: '2027-01-01T00:00:00Z',
  headless: false,
};

function flow(overrides: Partial<Flow>): Flow {
  return { phase: 'progress', step: 0, startedAt: 0, copied: true, turnedOn: { publicMcp: false, relay: false }, ...overrides };
}

function renderRow(platform: BotPlatform, props: Partial<BotRowProps> = {}) {
  const callbacks = { onConnect: vi.fn(), onCancel: vi.fn(), onRetry: vi.fn() };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <ul>
          <BotRow platform={platform} facts={FACTS} group={EMPTY} flow={undefined} forbidden={false} {...callbacks} {...props} />
        </ul>
      </DialogProvider>
    </QueryClientProvider>,
  );
  return { ...result, ...callbacks, queryClient };
}

beforeEach(() => {
  _resetBotsFlowStoreForTests();
  for (const fn of Object.values(api)) fn.mockReset();
  for (const fn of Object.values(taskApi)) fn.mockReset();
});

afterEach(() => {
  _resetBotsFlowStoreForTests();
});

describe('BotRow', () => {
  it('idle: shows the description, the cost line and Connect', async () => {
    const { onConnect } = renderRow('hermes');
    expect(screen.getByText('Has a shell, so it sets itself up from one prompt. Nothing on this machine turns on.')).toBeInTheDocument();
    expect(screen.getByTestId('bot-row-meta')).toHaveTextContent('1 click here · 1 paste in Hermes · 1 sign-in on overdeck.ai · 1 approval');
    expect(screen.queryByTestId('bot-row-badge')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Connect Hermes' }));
    expect(onConnect).toHaveBeenCalledWith('hermes');
  });

  it('pending connector request: shows the code and three radios with Read conversations checked', () => {
    renderRow('hermes', { group: { connections: [], pending: [{ kind: 'connector-request', row: accessRequest }] } });
    expect(screen.getByTestId('bot-row-badge')).toHaveTextContent('Needs you');
    expect(screen.getByText('Hermes bot wants to connect')).toBeInTheDocument();
    expect(screen.getByText('Approve only if Hermes shows this code:')).toBeInTheDocument();
    expect(screen.getByTestId('bot-row-approval-code')).toHaveTextContent('123 456');
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(screen.getByRole('radio', { name: /Read conversations/ })).toBeChecked();
    expect(screen.getByRole('group', { name: 'Hermes may' })).toBeInTheDocument();
  });

  it('approving a connector request at operate sends its scopes and shows the run-again text', async () => {
    api.decideConnectorAccessRequest.mockResolvedValue({ status: 200, body: { ok: true } });
    const { rerender } = renderRow('hermes', { group: { connections: [], pending: [{ kind: 'connector-request', row: accessRequest }] } });
    await userEvent.click(screen.getByRole('radio', { name: /Read, message and start work/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));

    expect(api.decideConnectorAccessRequest).toHaveBeenCalledWith(accessRequest.id, 'approve', ['read:state', 'read:conversations', 'tell', 'operate']);
    const stored = useBotsFlowStore.getState().flows.hermes;
    expect(stored).toMatchObject({ phase: 'approved', expect: { kind: 'connector', name: 'Hermes bot' } });

    // The request leaves when its query refetches; then the row shows the approved flow.
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <DialogProvider>
          <ul>
            <BotRow platform="hermes" facts={FACTS} group={EMPTY} flow={stored} forbidden={false} onConnect={vi.fn()} onCancel={vi.fn()} onRetry={vi.fn()} />
          </ul>
        </DialogProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText('Approved. Tell Hermes to run the command again; it connects then.')).toBeInTheDocument();
  });

  it('a second queued request opens with read checked and no error from the first', async () => {
    api.decideConnectorAccessRequest.mockResolvedValue({ status: 409, body: { error: 'already decided' } });
    const second: ConnectorAccessRequestRow = { ...accessRequest, id: 'cd'.repeat(16), name: 'Hermes two', code: '654 321' };
    const pendingBoth: BotRowGroup = {
      connections: [],
      pending: [
        { kind: 'connector-request', row: accessRequest },
        { kind: 'connector-request', row: second },
      ],
    };
    const { rerender } = renderRow('hermes', { group: pendingBoth });
    await userEvent.click(screen.getByRole('radio', { name: /Read, message and start work/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    // The first request leaves on refetch; the second takes its place in the same row.
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <DialogProvider>
          <ul>
            <BotRow
              platform="hermes"
              facts={FACTS}
              group={{ connections: [], pending: [{ kind: 'connector-request', row: second }] }}
              flow={undefined}
              forbidden={false}
              onConnect={vi.fn()}
              onCancel={vi.fn()}
              onRetry={vi.fn()}
            />
          </ul>
        </DialogProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText('Hermes two wants to connect')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Read conversations/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Read, message and start work/ })).not.toBeChecked();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an MCP sign-in needs the typed code, not a shown one, and sends it with read (PAN-6231)', async () => {
    api.decideMcpSignIn.mockResolvedValue({ status: 200, body: { status: 'approved' } });
    renderRow('chatgpt', { group: { connections: [], pending: [{ kind: 'mcp-approval', row: approval }] } });
    // The MCP sign-in shows no code and cannot be approved until the operator types one.
    expect(screen.queryByTestId('bot-row-approval-code')).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await userEvent.type(screen.getByTestId('bot-row-code-input'), 'qk7m-2p9x');
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(api.decideMcpSignIn).toHaveBeenCalledWith('approval-1', 'approve', 'read', 'qk7m-2p9x');
    expect(useBotsFlowStore.getState().flows.chatgpt).toMatchObject({ phase: 'approved', expect: { kind: 'sign-in', name: 'ChatGPT' } });
  });

  it('names the sign-in\'s origin, another device when not proven local (PAN-6283)', () => {
    renderRow('chatgpt', { group: { connections: [], pending: [{ kind: 'mcp-approval', row: approval }] } });
    expect(screen.getByTestId('bot-row-origin')).toHaveTextContent('From this machine');
  });

  it('names another device, with its address, for a direct caller the server did not prove local, and leaves the connector-request code alone (PAN-6283)', () => {
    const { unmount } = renderRow('chatgpt', { group: { connections: [], pending: [{ kind: 'mcp-approval', row: { ...approval, fromThisMachine: false, clientIp: '192.168.1.50' } }] } });
    expect(screen.getByTestId('bot-row-origin')).toHaveTextContent('From another device (192.168.1.50)');
    unmount();
    renderRow('hermes', { group: { connections: [], pending: [{ kind: 'connector-request', row: accessRequest }] } });
    expect(screen.getByTestId('bot-row-approval-code')).toHaveTextContent('123 456');
  });

  it('labels a known client in the heading and still records its raw name (PAN-6236 FR-6)', async () => {
    api.decideMcpSignIn.mockResolvedValue({ status: 200, body: { status: 'approved' } });
    renderRow('grok-bot', { group: { connections: [], pending: [{ kind: 'mcp-approval', row: { ...approval, clientName: 'Cursor' } }] } });
    expect(screen.getByText('Cursor (Grok Bot registers as Cursor) wants to connect')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('bot-row-code-input'), 'qk7m-2p9x');
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(useBotsFlowStore.getState().flows['grok-bot']).toMatchObject({ phase: 'approved', expect: { kind: 'sign-in', name: 'Cursor' } });
  });

  it('deny sends the deny call, returns the row to idle and announces it', async () => {
    api.decideConnectorAccessRequest.mockResolvedValue({ status: 200, body: { ok: true } });
    useBotsFlowStore.setState({ flows: { hermes: flow({ phase: 'prompt', value: 'prompt' }) } });
    renderRow('hermes', { group: { connections: [], pending: [{ kind: 'connector-request', row: accessRequest }] } });
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(api.decideConnectorAccessRequest).toHaveBeenCalledWith(accessRequest.id, 'deny', undefined);
    expect(useBotsFlowStore.getState().flows.hermes).toBeUndefined();
    expect(useBotsFlowStore.getState().announcement).toBe(DENIED_ANNOUNCEMENT);
  });

  it('a refused decision shows an alert and leaves the flow alone', async () => {
    api.decideMcpSignIn.mockResolvedValue({ status: 409, body: { error: 'already decided' } });
    renderRow('chatgpt', { group: { connections: [], pending: [{ kind: 'mcp-approval', row: approval }] } });
    await userEvent.type(screen.getByTestId('bot-row-code-input'), 'qk7m-2p9x');
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 409: already decided');
    expect(useBotsFlowStore.getState().flows.chatgpt).toBeUndefined();
  });

  it('connected: shows the level, and Manage → Disconnect removes the connector after the confirm', async () => {
    api.removeConnector.mockResolvedValue({ status: 200, body: { ok: true } });
    renderRow('hermes', { group: { connections: [{ kind: 'connector', row: connector }], pending: [] } });
    expect(screen.getByTestId('bot-row-badge')).toHaveTextContent('Connected');
    expect(screen.getByTestId('bot-row-meta')).toHaveTextContent(/^Read and send messages · connected /);

    const manage = screen.getByRole('button', { name: 'Manage Hermes' });
    expect(manage).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(manage);
    expect(manage).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(within(screen.getByTestId('bot-row-manage')).getByRole('button', { name: 'Disconnect' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Disconnect Hermes bot?');
    expect(within(dialog).getByText('It loses access to this machine at once. If the bot no longer runs, also revoke it on your account page: account.overdeck.ai/account')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(api.removeConnector).toHaveBeenCalledWith('conn-1'));
  });

  it('Disconnect on a sign-in revokes its family, and a cancelled confirm does nothing', async () => {
    api.revokeMcpSignIn.mockResolvedValue({ status: 200, body: { revoked: true } });
    renderRow('chatgpt', { group: { connections: [{ kind: 'sign-in', row: signIn }], pending: [] } });
    expect(screen.getByTestId('bot-row-meta')).toHaveTextContent(/^Read, message and start work · connected /);
    await userEvent.click(screen.getByRole('button', { name: 'Manage ChatGPT' }));

    await userEvent.click(within(screen.getByTestId('bot-row-manage')).getByRole('button', { name: 'Disconnect' }));
    const signInDialog = await screen.findByRole('alertdialog');
    expect(within(signInDialog).getByText('It loses access to this machine at once.')).toBeInTheDocument();
    await userEvent.click(within(signInDialog).getByRole('button', { name: 'Cancel' }));
    expect(api.revokeMcpSignIn).not.toHaveBeenCalled();

    await userEvent.click(within(screen.getByTestId('bot-row-manage')).getByRole('button', { name: 'Disconnect' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(api.revokeMcpSignIn).toHaveBeenCalledWith('fam-1'));
  });

  it('Manage names the managed bots that a sign-in may ask, from what the page has loaded (PAN-8187)', async () => {
    const { queryClient } = renderRow('chatgpt', { group: { connections: [{ kind: 'sign-in', row: signIn }], pending: [] } });
    await userEvent.click(screen.getByRole('button', { name: 'Manage ChatGPT' }));
    expect(screen.queryByText(/^May ask/)).toBeNull();
    const grant = { id: 'mbg_1', botId: 'mb_ops', principal: { kind: 'bot', id: signIn.clientId, label: 'ChatGPT' }, rights: ['request'], projects: null, createdAt: signIn.createdAt, expiresAt: null, revokedAt: null };
    act(() => queryClient.setQueryData(MANAGED_BOT_AUTHORITY_QUERY_KEY, { bots: [{ id: 'mb_ops', name: 'Ops', status: 'active', projects: [] }], waiting: [], grants: [grant], receipts: [], mayAdminister: true }));
    expect(await screen.findByText('May ask Ops')).toBeInTheDocument();
  });

  it('failed: shows a cross on the failed step, the error, what stays on, and Try again', async () => {
    const failed = flow({ phase: 'failed', step: 1, failedStep: 1, error: 'This plan has no relay add-on.', machineAfter: MACHINE_AFTER.closed });
    const { onRetry } = renderRow('chatgpt', { flow: failed });
    expect(screen.getByTestId('bot-row-badge')).toHaveTextContent('Failed');
    expect(screen.getByTestId('bot-step-failed-icon')).toBeInTheDocument();
    expect(screen.getByText('This plan has no relay add-on.')).toBeInTheDocument();
    expect(screen.getByText(MACHINE_AFTER.closed)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use Tailscale Funnel' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledWith('chatgpt');
  });

  it('failed on claude offers no Tailscale Funnel', () => {
    renderRow('claude', { flow: flow({ phase: 'failed', failedStep: 1, error: 'x', machineAfter: MACHINE_AFTER.closed }) });
    expect(screen.queryByRole('button', { name: 'Use Tailscale Funnel' })).toBeNull();
  });

  it('forbidden: renders no buttons, in any state', () => {
    const { unmount } = renderRow('hermes', { forbidden: true });
    expect(screen.queryAllByRole('button')).toEqual([]);
    unmount();
    const second = renderRow('hermes', { forbidden: true, group: { connections: [{ kind: 'connector', row: connector }], pending: [{ kind: 'connector-request', row: accessRequest }] } });
    expect(screen.queryAllByRole('button')).toEqual([]);
    second.unmount();
    renderRow('chatgpt', { forbidden: true, flow: flow({ phase: 'failed', failedStep: 0, error: 'x', machineAfter: MACHINE_AFTER.closed }) });
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('progress: lists the three steps and offers Cancel', async () => {
    const { onCancel } = renderRow('chatgpt', { flow: flow({ phase: 'progress', step: 1 }) });
    expect(screen.getByText('Turning on Public MCP')).toBeInTheDocument();
    expect(screen.getByText('Connecting to the overdeck.ai relay')).toBeInTheDocument();
    expect(screen.getByText("Getting a certificate for this machine's address")).toBeInTheDocument();
    expect(screen.getByTestId('bot-row-panel')).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel ChatGPT' }));
    expect(onCancel).toHaveBeenCalledWith('chatgpt');
  });

  it('address: shows the URL, the ChatGPT steps without the approval step, and the wait line', () => {
    const url = 'https://desk.mcp.overdeck.ai/mcp';
    renderRow('chatgpt', { flow: flow({ phase: 'address', value: url }) });
    expect(screen.getByTestId('bot-row-badge')).toHaveTextContent('Waiting for sign-in');
    expect(screen.getByText('The address is on your clipboard. Paste it in ChatGPT:')).toBeInTheDocument();
    expect(screen.getByText(url)).toBeInTheDocument();
    expect(screen.getByText(`Under Connection, enter the Server URL ${url}.`)).toBeInTheDocument();
    expect(screen.queryByText(/approve the Needs-you card/)).toBeNull();
    expect(screen.getByText('Waiting for ChatGPT to sign in. You can leave this page.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add to Claude' })).toBeNull();
    const steps = screen.getByText(`Under Connection, enter the Server URL ${url}.`).closest('ol');
    const tasks = screen.getByTestId('bot-tasks-setup');
    expect(steps!.compareDocumentPosition(tasks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(tasks).getByLabelText('Task instructions')).toHaveValue(BOT_TASKS_INSTRUCTIONS);
  });

  it('address on claude offers Add to Claude with the address and name filled in (PAN-6236 FR-1)', () => {
    const url = 'https://desk.mcp.overdeck.ai/mcp';
    renderRow('claude', { flow: flow({ phase: 'address', value: url }) });
    const link = screen.getByRole('link', { name: 'Add to Claude' });
    expect(link).toHaveAttribute('href', claudeAddConnectorLink({ url, name: 'Overdeck' }));
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('address on grok-bot and xai-api show their snippets; a refused clipboard says so', () => {
    const url = 'https://desk.mcp.overdeck.ai/mcp';
    const { unmount } = renderRow('grok-bot', { flow: flow({ phase: 'address', value: url, copied: false }) });
    expect(screen.getByText('Could not copy automatically. Use Copy.')).toBeInTheDocument();
    const steps = screen.getByRole('list', { name: 'Grok Bot steps' });
    expect(steps).toHaveTextContent(`Paste the address ${url}.`);
    expect(steps).toHaveTextContent('Select Add plugin, then Connect.');
    expect(steps).not.toHaveTextContent('approve the Needs-you card');
    expect(screen.queryByText(/"mcpServers"/)).toBeNull();
    expect(screen.getByText('Grok Bot signs in with OAuth on first use. Approve it here.')).toBeInTheDocument();
    expect(screen.getByText(GROK_BOT_PUBLIC_LIVE_STATUS)).toBeInTheDocument();
    expect(screen.queryByText(/has not been verified live/)).not.toBeInTheDocument();
    expect(within(screen.getByTestId('bot-tasks-setup')).getByLabelText('Task instructions')).toHaveValue(BOT_TASKS_INSTRUCTIONS);
    unmount();
    renderRow('xai-api', { flow: flow({ phase: 'address', value: url }) });
    expect(screen.getByText(/pan mcp oauth issue --name 'xAI API' --level read/)).toBeInTheDocument();
    expect(screen.getByText(/api\.x\.ai/)).toBeInTheDocument();
    expect(screen.queryByTestId('bot-tasks-setup')).toBeNull();
  });

  it('prompt: shows the prompt in a named region with Copy again', () => {
    renderRow('openclaw', { flow: flow({ phase: 'prompt', value: 'Please connect yourself' }) });
    expect(screen.getByText('The prompt is on your clipboard. Paste it into OpenClaw:')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Prompt for OpenClaw' })).toHaveTextContent('Please connect yourself');
    expect(screen.getByRole('button', { name: 'Copy again' })).toBeInTheDocument();
  });

  it('shows the connected line once after a flow finishes', () => {
    useBotsFlowStore.setState({ connected: { chatgpt: true } });
    renderRow('chatgpt', { group: { connections: [{ kind: 'sign-in', row: signIn }], pending: [] } });
    expect(screen.getByText('Connected. Try it: ask ChatGPT to list your Overdeck conversations.')).toBeInTheDocument();
  });
});

describe('BotRow task controls (PAN-6365)', () => {
  const family2: McpSignIn = { ...signIn, familyId: 'fam-2', createdAt: '2026-12-02T00:00:00Z', lastUsedAt: '2026-12-08T00:00:00Z' };

  function queuedTask(overrides: Partial<BotTaskRow> = {}): BotTaskRow {
    return {
      id: 'task-1',
      bot: { clientId: 'client-1', name: 'ChatGPT' },
      sender: { kind: 'operator', id: null, label: 'the operator' },
      status: 'queued',
      text: 'Post the demo video',
      files: [],
      createdAt: new Date().toISOString(),
      expiresAt: SOON,
      claimedAt: null,
      reportedAt: null,
      report: null,
      delivery: { state: 'none', error: null },
      ...overrides,
    };
  }

  it('a connector gets no Send a task button', async () => {
    renderRow('hermes', { group: { connections: [{ kind: 'connector', row: connector }], pending: [] } });
    await userEvent.click(screen.getByRole('button', { name: 'Manage Hermes' }));
    expect(screen.getByTestId('bot-row-manage')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Send a task/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tasks' })).toBeNull();
  });

  it('two families of one client get exactly one Send a task button, under the latest family', async () => {
    renderRow('chatgpt', { group: { connections: [{ kind: 'sign-in', row: signIn }, { kind: 'sign-in', row: family2 }], pending: [] } });
    await userEvent.click(screen.getByRole('button', { name: 'Manage ChatGPT' }));
    expect(screen.getAllByRole('button', { name: 'Send a task to ChatGPT' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Tasks' })).toHaveLength(1);
    const items = within(screen.getByTestId('bot-row-manage')).getAllByRole('listitem');
    expect(within(items[1]).getByRole('button', { name: 'Send a task to ChatGPT' })).toBeInTheDocument();
  });

  it('a forbidden viewer gets no task controls and fetches no tasks', () => {
    renderRow('chatgpt', { forbidden: true, group: { connections: [{ kind: 'sign-in', row: signIn }], pending: [] } });
    expect(screen.queryByRole('button', { name: /Send a task/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tasks' })).toBeNull();
    expect(taskApi.loadBotTasks).not.toHaveBeenCalled();
  });

  it('Tasks opens the list of the client id and closes it again', async () => {
    taskApi.loadBotTasks.mockResolvedValue([]);
    renderRow('chatgpt', { group: { connections: [{ kind: 'sign-in', row: signIn }], pending: [] } });
    await userEvent.click(screen.getByRole('button', { name: 'Manage ChatGPT' }));
    const tasks = screen.getByRole('button', { name: 'Tasks' });
    expect(tasks).toHaveAttribute('aria-expanded', 'false');
    expect(taskApi.loadBotTasks).not.toHaveBeenCalled();
    await userEvent.click(tasks);
    expect(tasks).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('No tasks sent to this bot yet.')).toBeInTheDocument();
    expect(taskApi.loadBotTasks).toHaveBeenCalledWith('client-1');
    expect(screen.getByTestId('bot-task-list').id).toBe(tasks.getAttribute('aria-controls'));
    await userEvent.click(tasks);
    expect(screen.queryByTestId('bot-task-list')).toBeNull();
  });

  it('sending a task closes the dialog, opens the list and announces the send', async () => {
    taskApi.sendBotTask.mockResolvedValue({ status: 201, body: { task: queuedTask() } });
    taskApi.loadBotTasks.mockResolvedValue([queuedTask()]);
    renderRow('chatgpt', { group: { connections: [{ kind: 'sign-in', row: signIn }], pending: [] } });
    await userEvent.click(screen.getByRole('button', { name: 'Manage ChatGPT' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send a task to ChatGPT' }));
    const dialog = screen.getByRole('dialog', { name: 'Send a task to ChatGPT' });
    await userEvent.type(within(dialog).getByLabelText('Task'), 'Post the demo video');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(taskApi.sendBotTask).toHaveBeenCalledWith({ bot: 'client-1', text: 'Post the demo video', files: [], expiresInHours: 168 });
    expect(screen.getByRole('button', { name: 'Tasks' })).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByTestId('bot-task-row')).toHaveAttribute('data-status', 'queued');
    expect(useBotsFlowStore.getState().announcement).toBe('Task sent to ChatGPT.');
  });

  it('keeps the draft and the open list when the task target moves to another family', async () => {
    taskApi.loadBotTasks.mockResolvedValue([]);
    const before: BotRowGroup = { connections: [{ kind: 'sign-in', row: signIn }, { kind: 'sign-in', row: { ...family2, lastUsedAt: null, createdAt: '2026-11-30T00:00:00Z' } }], pending: [] };
    const { rerender, queryClient, onConnect, onCancel, onRetry } = renderRow('chatgpt', { group: before });
    await userEvent.click(screen.getByRole('button', { name: 'Manage ChatGPT' }));
    let items = within(screen.getByTestId('bot-row-manage')).getAllByRole('listitem');
    expect(within(items[0]).getByRole('button', { name: 'Send a task to ChatGPT' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Tasks' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send a task to ChatGPT' }));
    await userEvent.type(screen.getByLabelText('Task'), 'Half typed');

    // The next sign-in poll finds fam-2 used more recently: the buttons move to it.
    rerender(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <ul>
            <BotRow platform="chatgpt" facts={FACTS} group={{ connections: [{ kind: 'sign-in', row: signIn }, { kind: 'sign-in', row: family2 }], pending: [] }} flow={undefined} forbidden={false} onConnect={onConnect} onCancel={onCancel} onRetry={onRetry} />
          </ul>
        </DialogProvider>
      </QueryClientProvider>,
    );
    items = within(screen.getByTestId('bot-row-manage')).getAllByRole('listitem');
    expect(within(items[1]).getByRole('button', { name: 'Send a task to ChatGPT' })).toBeInTheDocument();
    expect(within(items[0]).queryByRole('button', { name: 'Send a task to ChatGPT' })).toBeNull();
    expect((screen.getByLabelText('Task') as HTMLTextAreaElement).value).toBe('Half typed');
    expect(screen.getByRole('button', { name: 'Tasks' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps the open dialog and its draft when an approval request replaces the Manage panel', async () => {
    const connected: BotRowGroup = { connections: [{ kind: 'sign-in', row: signIn }], pending: [] };
    const { rerender, queryClient, onConnect, onCancel, onRetry } = renderRow('chatgpt', { group: connected });
    const renderGroup = (group: BotRowGroup) => rerender(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <ul>
            <BotRow platform="chatgpt" facts={FACTS} group={group} flow={undefined} forbidden={false} onConnect={onConnect} onCancel={onCancel} onRetry={onRetry} />
          </ul>
        </DialogProvider>
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Manage ChatGPT' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send a task to ChatGPT' }));
    await userEvent.type(screen.getByLabelText('Task'), 'Half typed');

    renderGroup({ connections: connected.connections, pending: [{ kind: 'mcp-approval', row: approval }] });
    expect(screen.getByTestId('bot-row-approval')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-row-manage')).toBeNull();
    expect((screen.getByLabelText('Task') as HTMLTextAreaElement).value).toBe('Half typed');

    renderGroup(connected);
    expect((screen.getByLabelText('Task') as HTMLTextAreaElement).value).toBe('Half typed');
  });

  it('a refetch turns a queued task into a done one with its report and link', async () => {
    taskApi.loadBotTasks.mockResolvedValue([queuedTask()]);
    const { queryClient } = renderRow('chatgpt', { group: { connections: [{ kind: 'sign-in', row: signIn }], pending: [] } });
    await userEvent.click(screen.getByRole('button', { name: 'Manage ChatGPT' }));
    await userEvent.click(screen.getByRole('button', { name: 'Tasks' }));
    expect(await screen.findByText('Queued')).toBeInTheDocument();

    taskApi.loadBotTasks.mockResolvedValue([
      queuedTask({ status: 'done', report: { text: 'Posted to YouTube.', links: ['https://youtu.be/demo'], reason: null } }),
    ]);
    await queryClient.invalidateQueries({ queryKey: ['bot-tasks', 'client-1'] });
    expect(await screen.findByText('Done')).toBeInTheDocument();
    expect(screen.getByTestId('bot-task-row')).toHaveAttribute('data-status', 'done');
    expect(screen.getByTestId('bot-task-report')).toHaveTextContent('Posted to YouTube.');
    expect(screen.getByRole('link', { name: 'https://youtu.be/demo' })).toHaveAttribute('rel', 'noreferrer noopener');
  });
});
