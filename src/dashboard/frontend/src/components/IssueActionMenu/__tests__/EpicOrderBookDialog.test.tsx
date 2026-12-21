/**
 * PAN-6398 WI-7: the epic preview dialog runs a dry run on open, shows the
 * build order with prerequisite reasons, and writes once on confirm.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../DialogProvider';
import { EpicOrderBookDialog } from '../EpicOrderBookDialog';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const ISSUES = ['PAN-6146', 'PAN-6147', 'PAN-6148', 'PAN-6149', 'PAN-6150', 'PAN-6141'];
const PREREQS: Record<string, string[]> = {
  'PAN-6147': ['PAN-6146'], 'PAN-6148': ['PAN-6147'], 'PAN-6149': ['PAN-6148'], 'PAN-6150': ['PAN-6149'], 'PAN-6141': ['PAN-6146'],
};

function preview(over: Record<string, unknown> = {}) {
  return {
    epic: 'PAN-6139',
    epicTitle: 'Connect epic',
    hasChildren: true,
    target: { kind: 'new', name: 'Connect epic' },
    items: ISSUES.map((issue, index) => ({
      issue,
      title: null,
      position: index + 1,
      order: index + 1,
      prereqs: (PREREQS[issue] ?? []).map((prereq) => ({ issue: prereq, reason: { kind: 'dependency' }, label: `${prereq} (dependency)` })),
    })),
    external: [],
    skipped: [{ issue: 'PAN-6140', reason: 'closed', sentence: 'PAN-6140 is closed.' }],
    laneAConcurrency: 1,
    written: false,
    bookId: null,
    ...over,
  };
}

function stubFetch(answer: (body: Record<string, unknown>) => Response) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => answer(JSON.parse(String(init?.body)) as Record<string, unknown>));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const sentBodies = (fetchMock: ReturnType<typeof stubFetch>) =>
  fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);

function renderDialog(props: Partial<Parameters<typeof EpicOrderBookDialog>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = vi.fn();
  const onAddAlone = vi.fn(async () => undefined);
  render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <EpicOrderBookDialog epicId="PAN-6139" epicTitle="Connect epic" target={null} onClose={onClose} onAddAlone={onAddAlone} {...props} />
      </DialogProvider>
    </QueryClientProvider>,
  );
  return { onClose, onAddAlone };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('EpicOrderBookDialog', () => {
  it('shows the build order with reasons and skipped sentences, and writes once on confirm', async () => {
    const fetchMock = stubFetch((body) => Response.json(body['dryRun'] ? preview() : preview({ written: true, bookId: '2026-12-21-connect-epic' })));
    const { onClose } = renderDialog();

    expect(await screen.findByText('1. PAN-6146')).toBeInTheDocument();
    for (const [index, issue] of ISSUES.entries()) expect(screen.getByText(`${index + 1}. ${issue}`)).toBeInTheDocument();
    expect(screen.getAllByText('after PAN-6146 (dependency)')).toHaveLength(2);
    expect(screen.getByText('PAN-6140 is closed.')).toBeInTheDocument();
    expect(screen.getByText(/It runs 1 at a time; raise the parallel limit on the Orders page\./)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Create book and add 6 issues' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sentBodies(fetchMock)).toEqual([
      { epic: 'PAN-6139', dryRun: true },
      { epic: 'PAN-6139', name: 'Connect epic', dryRun: false },
    ]);
  });

  it('offers the single-issue add when the epic has no children', async () => {
    stubFetch(() => Response.json(preview({ hasChildren: false, items: [], skipped: [] })));
    const { onAddAlone, onClose } = renderDialog({ target: { bookId: '2026-12-01-book', bookName: 'Winter book' } });

    expect(await screen.findByText('PAN-6139 has no child issues in the backlog sequence.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add PAN-6139 alone' }));
    await waitFor(() => expect(onAddAlone).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('shows the cycle refusal and no confirm button', async () => {
    stubFetch(() => Response.json({ error: 'dependency cycle: PAN-6141 → PAN-6146 → PAN-6141' }, { status: 409 }));
    renderDialog();

    expect(await screen.findByText('dependency cycle: PAN-6141 → PAN-6146 → PAN-6141')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create book and add/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
});
