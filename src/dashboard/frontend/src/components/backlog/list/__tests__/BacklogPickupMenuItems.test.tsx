import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

import { ContextMenuContent, ContextMenuRoot, ContextMenuTrigger } from '../../../shared/ContextMenu';
import type { PickupFacts } from '../../pickupStatus';
import type { BacklogGroupKey } from '../rowStatus';
import { BacklogPickupMenuItems } from '../BacklogPickupMenuItems';

const FACTS: PickupFacts = {
  ready: false, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: false, objection: false, gate: 'auto', epic: false,
};

let client: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  toastMock.success.mockReset();
  toastMock.error.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function openMenu(group: BacklogGroupKey, facts: Partial<PickupFacts> = {}) {
  render(
    <QueryClientProvider client={client}>
      <ContextMenuRoot>
        <ContextMenuTrigger>Row</ContextMenuTrigger>
        <ContextMenuContent>
          <BacklogPickupMenuItems issueId="PAN-7" group={group} facts={{ ...FACTS, ...facts }} />
        </ContextMenuContent>
      </ContextMenuRoot>
    </QueryClientProvider>,
  );
  fireEvent.contextMenu(screen.getByText('Row'));
}

function postedBody(): unknown {
  const call = fetchMock.mock.calls.find(([url, init]) => url === '/api/backlog/sequence/labels' && (init as RequestInit)?.method === 'POST');
  return call ? JSON.parse(String((call[1] as RequestInit).body)) : undefined;
}

describe('BacklogPickupMenuItems', () => {
  it('shows Release only for a Not released row', () => {
    openMenu('notReleased');
    expect(screen.getByText('Pickup')).toBeInTheDocument();
    expect(screen.getByTestId('pickup-release')).toHaveTextContent('Release, start in its turn');
  });

  it.each(['next', 'queued', 'waiting', 'needsPlan', 'held'] as const)('hides Release for a %s row', (group) => {
    openMenu(group);
    expect(screen.queryByTestId('pickup-release')).toBeNull();
  });

  it.each([
    ['parked', { parked: true }],
    ['vetoed', { vetoed: true }],
    ['epic', { epic: true }],
  ] as const)('hides Park for a %s row', (_name, facts) => {
    openMenu('held', facts);
    expect(screen.queryByTestId('pickup-park')).toBeNull();
  });

  it('shows Unpark only for a parked row', () => {
    openMenu('held', { parked: true });
    expect(screen.getByTestId('pickup-unpark')).toBeInTheDocument();
  });

  it('hides Unpark for a row that is not parked', () => {
    openMenu('notReleased');
    expect(screen.queryByTestId('pickup-unpark')).toBeNull();
    expect(screen.getByTestId('pickup-park')).toBeInTheDocument();
  });

  it.each([
    ['pickup-release', 'notReleased', {}, { issueId: 'PAN-7', ready: true, released: true }, 'PAN-7 is released and starts in its turn'],
    ['pickup-park', 'notReleased', {}, { issueId: 'PAN-7', parked: true }, 'PAN-7 is parked'],
    ['pickup-unpark', 'held', { parked: true }, { issueId: 'PAN-7', parked: false }, 'PAN-7 is no longer parked'],
  ] as const)('%s posts the exact body and invalidates both keys', async (testId, group, facts, body, toastText) => {
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    openMenu(group, facts);
    fireEvent.click(screen.getByTestId(testId));

    await waitFor(() => expect(postedBody()).toEqual(body));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith(toastText));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['backlog-sequence'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['backlog-issue-state', 'PAN-7'] });
  });

  it('shows why an issue stays parked, and what is not complete after Unpark (PAN-7962)', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'PAN-7 stays parked: why' }), { status: 409 }));
    openMenu('held', { parked: true });
    fireEvent.click(screen.getByTestId('pickup-unpark'));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('PAN-7 stays parked: why'));
    expect(toastMock.success).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ status: 'ok', note: 'not committed' })));
    fireEvent.contextMenu(screen.getByText('Row'));
    fireEvent.click(await screen.findByTestId('pickup-unpark'));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('PAN-7 is no longer parked', { description: 'not committed' }));
  });

  it('toasts the HTTP status when the write is refused', async () => {
    fetchMock.mockImplementation(async () => new Response('{}', { status: 403 }));
    openMenu('notReleased');
    fireEvent.click(screen.getByTestId('pickup-park'));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Could not change PAN-7: HTTP 403'));
    expect(toastMock.success).not.toHaveBeenCalled();
  });
});
