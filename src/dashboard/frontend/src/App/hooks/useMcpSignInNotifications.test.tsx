/**
 * PAN-6236 FR-7 (b): a waiting MCP sign-in raises one pending-input notification for a root
 * viewer, dismissed when the sign-in leaves the waiting list; a paired device is never notified.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ loadAnywhereStatus: vi.fn(), fetchMcpSignInApprovals: vi.fn() }));
vi.mock('../../components/Settings/anywhere/anywhereApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../components/Settings/anywhere/anywhereApi')>()),
  loadAnywhereStatus: api.loadAnywhereStatus,
  fetchMcpSignInApprovals: api.fetchMcpSignInApprovals,
}));

const notify = vi.hoisted(() => ({ show: vi.fn(), dismiss: vi.fn() }));
vi.mock('./usePermissionNotifications', () => ({
  showPendingInputNotification: notify.show,
  dismissPendingInputNotification: notify.dismiss,
}));

import { MCP_OAUTH_APPROVALS_QUERY_KEY, type McpSignInApproval } from '../../components/Settings/anywhere/anywhereApi';
import { useMcpSignInNotifications } from './useMcpSignInNotifications';

const CURSOR: McpSignInApproval = {
  id: 'approval-1',
  clientId: 'client-1',
  clientName: 'Cursor',
  redirectHost: 'grok.com',
  requestedLevel: 'read',
  ingress: null,
  clientIp: '127.0.0.1',
  createdAt: '2026-12-06T21:58:00.000Z',
  expiresAt: '2026-12-06T22:08:00.000Z',
};

let client: QueryClient;

function renderNotifications() {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useMcpSignInNotifications(), { wrapper });
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.loadAnywhereStatus.mockResolvedValue({ viewer: { kind: 'root-session' } });
  api.fetchMcpSignInApprovals.mockResolvedValue([CURSOR]);
});

afterEach(() => {
  client.clear();
  vi.clearAllMocks();
  window.history.pushState({}, '', '/');
});

describe('useMcpSignInNotifications', () => {
  it('announces a waiting sign-in once, with the client label but never the code (PAN-6231)', async () => {
    const { rerender } = renderNotifications();
    await waitFor(() => expect(notify.show).toHaveBeenCalledTimes(1));
    const [tag, title, body] = notify.show.mock.calls[0]!;
    expect(tag).toBe('mcp-sign-in::approval-1');
    expect(title).toBe('Cursor (Grok Bot registers as Cursor) wants to sign in');
    expect(body).not.toContain('XKWS-YKCA');
    expect(body).toContain('type the code shown on the sign-in page');

    rerender();
    await act(() => client.refetchQueries({ queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY }));
    expect(notify.show).toHaveBeenCalledTimes(1);
  });

  it('opens the Bots page when the notification is clicked', async () => {
    renderNotifications();
    await waitFor(() => expect(notify.show).toHaveBeenCalledTimes(1));
    const onOpen = notify.show.mock.calls[0]![3] as () => void;
    onOpen();
    expect(window.location.pathname).toBe('/bots');
  });

  it('dismisses the notification when the sign-in leaves the waiting list', async () => {
    renderNotifications();
    await waitFor(() => expect(notify.show).toHaveBeenCalledTimes(1));
    act(() => { client.setQueryData(MCP_OAUTH_APPROVALS_QUERY_KEY, []); });
    await waitFor(() => expect(notify.dismiss).toHaveBeenCalledWith('mcp-sign-in::approval-1'));
  });

  it('never announces the same sign-in twice after a failed poll empties the list (CodeRabbit)', async () => {
    renderNotifications();
    await waitFor(() => expect(notify.show).toHaveBeenCalledTimes(1));
    act(() => { client.setQueryData(MCP_OAUTH_APPROVALS_QUERY_KEY, []); });
    await waitFor(() => expect(notify.dismiss).toHaveBeenCalledTimes(1));
    act(() => { client.setQueryData(MCP_OAUTH_APPROVALS_QUERY_KEY, [CURSOR]); });
    await act(() => client.refetchQueries({ queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY }));
    expect(notify.show).toHaveBeenCalledTimes(1);
  });

  it('never notifies a paired device, and polls in the background for a root viewer', async () => {
    api.loadAnywhereStatus.mockResolvedValue({ viewer: { kind: 'device' } });
    renderNotifications();
    await waitFor(() => expect(client.getQueryState(['anywhere-status'])?.status).toBe('success'));
    expect(api.fetchMcpSignInApprovals).not.toHaveBeenCalled();
    expect(notify.show).not.toHaveBeenCalled();
    const query = client.getQueryCache().find({ queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY });
    expect(query?.observers[0]?.options.refetchIntervalInBackground).toBe(true);
  });
});
