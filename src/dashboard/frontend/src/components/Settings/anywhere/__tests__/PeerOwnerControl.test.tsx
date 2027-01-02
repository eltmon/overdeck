/** PAN-7886: "Belongs to" on the rows of linked machines and connected apps. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../../DialogProvider';
import { AccessTokensPanel } from '../AccessTokensPanel';
import { BotsPanel } from '../BotsPanel';
import { MachinesPanel } from '../MachinesPanel';
import { PeerOwnerControl } from '../PeerOwnerControl';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const AT = '2026-11-01T00:00:00.000Z';
const LINK = {
  id: 'link-1', environmentId: 'env-desk', label: 'desk', fingerprint: 'a1b2', access: 'operator', state: 'online', stateDetail: null,
  currentRoute: null, routes: [], lastHeartbeatAt: null, incident: null, peerVersion: null, createdAt: AT,
};
const ANSWERS: Record<string, unknown> = {
  '/api/machines': {
    self: { environmentId: 'env-self', label: 'studio', fingerprint: '1111', shareConversations: true },
    links: [LINK, { ...LINK, id: 'link-2', environmentId: 'env-old', label: 'old', state: 'revoked' }],
    inbound: [{ tokenId: 'tok-9', environmentId: 'env-laptop', label: 'laptop', fingerprint: 'c3d4', access: 'operator', createdAt: AT, lastUsedAt: null }],
  },
  '/api/connectors': { connectors: [{ id: 'c-1', name: 'Hermes', scopes: ['tell'], clientId: 'client-1', createdAt: AT, lastUsedAt: null }], requests: [] },
  '/api/mcp-oauth/sign-ins': { signIns: [{ familyId: 'fam-1', clientId: 'odc_1', clientName: 'ChatGPT', level: 'operate', scopes: [], createdAt: AT, lastUsedAt: null, accessExpiresAt: null, refreshExpiresAt: AT, headless: false, sharedAddress: false }] },
  '/api/access-tokens': {
    tokens: [
      { id: 'tok-1', name: 'My script', scopes: ['tell'], createdAt: AT, lastUsedAt: null },
      { id: 'tok-2', name: 'Ended', scopes: ['tell'], createdAt: AT, lastUsedAt: null, revokedAt: AT },
      { id: 'tok-3', name: 'agent-pan-1', scopes: ['tell'], createdAt: AT, lastUsedAt: null, agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' },
    ],
  },
};

let owners: Record<string, { owner: string; proof: string }>;
let ownersStatus: number;
let fetchMock: ReturnType<typeof vi.fn>;

const answer = (status: number, body: unknown) => Promise.resolve({ status, ok: status < 300, json: async () => body } as Response);
const puts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT').map(([, init]) => JSON.parse(String((init as RequestInit).body)) as unknown);

function show(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}

const control = (name: string) => screen.findByRole('combobox', { name: `Belongs to: ${name}` });

beforeEach(() => {
  owners = {};
  ownersStatus = 200;
  fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = input.toString();
    if (url === '/api/peer-owners' && init?.method === 'PUT') {
      const { peer, owner } = JSON.parse(String(init.body)) as { peer: string; owner: string | null };
      if (owner === null) delete owners[peer];
      else owners[peer] = { owner, proof: 'owner-said' };
      return answer(200, { ok: true });
    }
    if (url === '/api/peer-owners') return answer(ownersStatus, ownersStatus === 200 ? { owners: { ...owners } } : { error: 'refused' });
    return url in ANSWERS ? answer(200, ANSWERS[url]) : answer(404, { error: 'not found' });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('PeerOwnerControl', () => {
  it('ac3: stands on a linked and an inbound machine and says Not set without a fact', async () => {
    show(<MachinesPanel />);
    expect(await control('desk')).toHaveDisplayValue('Not set');
    expect(await control('laptop')).toHaveDisplayValue('Not set');
    expect(within(screen.getByTestId('machine-link-link-1')).getByText('It works as yours until you say that it belongs to somebody else.')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Belongs to: old' })).toBeNull();
  });

  it('ac3: stands on a connector', async () => {
    owners['connector:client-1'] = { owner: 'other', proof: 'owner-said' };
    show(<BotsPanel />);
    expect(await control('Hermes')).toHaveDisplayValue('Somebody else');
    expect(screen.getByText(/^What it sends waits in To approve\./)).toBeInTheDocument();
  });

  it('ac3: stands on an own active token and a sign-in, and never on the token of an agent', async () => {
    const user = userEvent.setup();
    show(<AccessTokensPanel />);
    expect(await control('My script')).toHaveDisplayValue('Not set');
    expect(await control('ChatGPT')).toHaveDisplayValue('Not set');
    expect(screen.getByText(/All sign-ins of this app share this\.$/)).toBeInTheDocument();
    await user.click(screen.getByTestId('show-agent-tokens'));
    expect(screen.getByText('agent-pan-1')).toBeInTheDocument();
    expect(screen.getAllByRole('combobox')).toHaveLength(2);
  });

  it('shows how a machine is known to be mine', async () => {
    owners['machine:env-desk'] = { owner: 'mine', proof: 'account' };
    show(<PeerOwnerControl peer="machine:env-desk" name="desk" />);
    expect(await control('desk')).toHaveDisplayValue('Me');
    expect(screen.getByText('This machine is signed in to your overdeck.ai account.')).toBeInTheDocument();
  });

  it('asks before Somebody else, and changes nothing when the owner cancels', async () => {
    const user = userEvent.setup();
    show(<PeerOwnerControl peer="machine:env-desk" name="desk" />);
    await user.selectOptions(await control('desk'), 'Somebody else');
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Open connections of desk close now. Its messages, answers and starts wait for you. It can no longer stop work, plan messages or take over a conversation with Pull here. Bots that you shared with it go on.');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(puts()).toEqual([]);
    expect(await control('desk')).toHaveDisplayValue('Not set');

    await user.selectOptions(await control('desk'), 'Somebody else');
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'It belongs to somebody else' }));
    await waitFor(() => expect(puts()).toEqual([{ peer: 'machine:env-desk', owner: 'other' }]));
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveDisplayValue('Somebody else'));
  });

  it('stores Me and Not set without a question', async () => {
    const user = userEvent.setup();
    owners['machine:env-desk'] = { owner: 'other', proof: 'owner-said' };
    show(<PeerOwnerControl peer="machine:env-desk" name="desk" />);
    await user.selectOptions(await control('desk'), 'Me');
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveDisplayValue('Me'));
    await user.selectOptions(await control('desk'), 'Not set');
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveDisplayValue('Not set'));
    expect(puts()).toEqual([{ peer: 'machine:env-desk', owner: 'mine' }, { peer: 'machine:env-desk', owner: null }]);
  });

  it('shows nothing where the browser may not ask, and says so when the facts cannot be read', async () => {
    ownersStatus = 403;
    const refused = show(<PeerOwnerControl peer="machine:env-desk" name="desk" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('combobox')).toBeNull();
    refused.unmount();
    ownersStatus = 500;
    show(<PeerOwnerControl peer="machine:env-desk" name="desk" />);
    expect(await screen.findByText('Could not load whose it is: refused')).toBeInTheDocument();
  });
});
