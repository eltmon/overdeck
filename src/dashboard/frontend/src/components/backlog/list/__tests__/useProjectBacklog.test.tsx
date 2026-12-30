import type { ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PipelineState, SequenceNode } from '../../sequence';
import { useProjectBacklog } from '../useProjectBacklog';

const PICKABLE: PipelineState = {
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: true, objection: false, gate: 'auto',
};

function node(issueId: string, rank: number, state: Partial<PipelineState> = {}): SequenceNode {
  return {
    issueId, title: `Title ${issueId}`, rank, size: 'M', importance: 'medium', score: 0, condition: '',
    dependsOn: [], why: '', gate: 'auto', planning: '', inPipeline: false, state: { ...PICKABLE, ...state },
  };
}

const NODES = [node('PAN-1', 1, { planned: false }), node('PAN-2', 2, { planned: false }), node('MIN-7', 3)];

const BOOKS = [
  { name: 'Next book', phase: 'queued', items: [{ issue: 'PAN-2' }] },
  { name: 'December intake', phase: 'active', items: [{ issue: 'PAN-1' }] },
];

type Answer = { status: number; body: unknown } | 'pending';

function stubFetch(sequence: Answer, orders: Answer = { status: 200, body: { books: BOOKS } }) {
  const respond = (answer: Answer) => (answer === 'pending'
    ? new Promise<Response>(() => {})
    : Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status })));
  vi.stubGlobal('fetch', vi.fn((url: string) => respond(String(url).includes('/api/orders') ? orders : sequence)));
}

const wordsOf = () => ({ text: 'Not started', headline: 'Not started', sentence: '' });

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function renderBacklog(
  prefixes: readonly string[] | null,
  laneIssueIds: ReadonlySet<string> = new Set(),
  projectKey: string | null = null,
) {
  return renderHook(() => useProjectBacklog({ projectKey, prefixes, laneIssueIds, wordsOf }), { wrapper });
}

describe('useProjectBacklog', () => {
  it('is loading, never none, while the sequence is pending', async () => {
    stubFetch('pending');
    const { result } = renderBacklog(['PAN']);
    expect(result.current.state).toBe('loading');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(result.current.state).toBe('loading');
  });

  it('is loading while the prefixes are unknown', async () => {
    stubFetch({ status: 200, body: { nodes: NODES, edges: [] } });
    const { result } = renderBacklog(null);
    await waitFor(() => expect(client.getQueryData(['backlog-sequence'])).toBeDefined());
    expect(result.current.state).toBe('loading');
  });

  it('choose-homes-ui.ac4: leaves out a ticket whose home is another project and keeps a homeless one (PAN-7807)', async () => {
    stubFetch({ status: 200, body: { nodes: NODES, edges: [] } });
    const isElsewhere = (issueId: string) => issueId === 'PAN-1';
    const { result } = renderHook(() => useProjectBacklog({ projectKey: null, prefixes: ['PAN'], laneIssueIds: new Set(), wordsOf, isElsewhere }), { wrapper });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.rows.map((row) => row.issueId)).toEqual(['PAN-2']);
  });

  it('is none for a project whose prefix has no node', async () => {
    stubFetch({ status: 200, body: { nodes: NODES, edges: [] } });
    const { result } = renderBacklog(['KRUX']);
    await waitFor(() => expect(result.current.state).toBe('none'));
    expect(result.current.rows).toEqual([]);
  });

  it('lists only the rows of this project and leaves out lane issues', async () => {
    stubFetch({ status: 200, body: { nodes: [...NODES, node('PAN-3', 4)], edges: [] } });
    const { result } = renderBacklog(['pan'], new Set(['PAN-3']));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.rows.map((r) => r.issueId)).toEqual(['PAN-1', 'PAN-2']);
    expect(result.current.nodeById.has('PAN-3')).toBe(true);
    expect(result.current.nodeById.has('MIN-7')).toBe(false);
  });

  it('is error when the sequence answers HTTP 500, and refetch asks again', async () => {
    stubFetch({ status: 500, body: {} });
    const { result } = renderBacklog(['PAN']);
    await waitFor(() => expect(result.current.state).toBe('error'));
    const sequenceCalls = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([url]) => String(url) === '/api/backlog/sequence').length;
    const before = sequenceCalls();
    result.current.refetch();
    await waitFor(() => expect(sequenceCalls()).toBe(before + 1));
  });

  it('every row id starts with the prefix asked for', async () => {
    stubFetch({ status: 200, body: { nodes: NODES, edges: [] } });
    const { result } = renderBacklog(['MIN']);
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.rows.every((r) => r.issueId.startsWith('MIN-'))).toBe(true);
    expect(result.current.rows).toHaveLength(1);
  });

  it('marks Queued only from the phase: active book, not the queued one', async () => {
    stubFetch({ status: 200, body: { nodes: NODES, edges: [] } });
    const { result } = renderBacklog(['PAN']);
    await waitFor(() => expect(result.current.state).toBe('ready'));
    const byId = new Map(result.current.rows.map((r) => [r.issueId, r]));
    expect(byId.get('PAN-1')?.group).toBe('queued');
    expect(byId.get('PAN-1')?.status.rest).toBe(': in order book December intake');
    expect(byId.get('PAN-2')?.group).toBe('needsPlan');
  });

  it('shares its cache with the /backlog page keys', async () => {
    stubFetch({ status: 200, body: { nodes: NODES, edges: [] } });
    const { result } = renderBacklog(['PAN']);
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(client.getQueryData(['order-books'])).toEqual(BOOKS);
    expect((client.getQueryData(['backlog-sequence']) as { nodes: SequenceNode[] }).nodes).toHaveLength(3);
  });
});

describe('useProjectBacklog per project (PAN-1999)', () => {
  it('fetches the named project\'s sequence', async () => {
    stubFetch({ status: 200, body: { nodes: [node('MIN-7', 1)], edges: [] } });
    const { result } = renderBacklog(['MIN'], new Set(), 'mind-your-now');
    await waitFor(() => expect(result.current.state).toBe('ready'));
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(urls).toContain('/api/backlog/sequence?project=mind-your-now');
  });

  it('fetches the dashboard sequence with no project parameter when the key is null', async () => {
    stubFetch({ status: 200, body: { nodes: NODES, edges: [] } });
    const { result } = renderBacklog(['PAN'], new Set(), null);
    await waitFor(() => expect(result.current.state).toBe('ready'));
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(urls).toContain('/api/backlog/sequence');
    expect(urls.some((url) => url.includes('project='))).toBe(false);
  });
});
