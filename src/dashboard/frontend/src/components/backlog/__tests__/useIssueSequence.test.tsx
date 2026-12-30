import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../../lib/queryClientOptions';
import { useIssueSequence, useSequenceChoices } from '../useIssueSequence';
import { usePickupState } from '../usePickupState';

const PICKUP = {
  issueId: 'PAN-1', gate: 'auto', planning: null, inSequence: true, condition: 'stale',
  state: { ready: false, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' },
};

let down = true;
const fetchMock = vi.fn(async (input: RequestInfo | URL) => (down
  ? new Response('{}', { status: 500 })
  : new Response(JSON.stringify(String(input).includes('issue-state') ? PICKUP : { nodes: [], edges: [], project: 'overdeck' }), { status: 200 })));
const calls = (path: string) => fetchMock.mock.calls.filter(([input]) => String(input).startsWith(path)).length;
const both = () => [calls('/api/backlog/sequence?issue=PAN-1'), calls('/api/backlog/issue-state?issueId=PAN-1')];

function Part() {
  const sequence = useIssueSequence('pan-1');
  const pickup = usePickupState('PAN-1');
  return <button type="button" onClick={sequence.refetch}>{sequence.state} {String(pickup.condition)}</button>;
}

let client: QueryClient;
const page = (parts: number) => (
  <QueryClientProvider client={client}>{Array.from({ length: parts }, (_, i) => <Part key={i} />)}</QueryClientProvider>
);
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  down = true;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
});

afterEach(() => {
  client.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the reads of one issue after a failure', () => {
  it('asks once in 29 seconds while three parts mount, and again after 30', async () => {
    const { rerender } = render(page(1));
    await wait(1_000);
    expect(screen.getByRole('button').textContent).toBe('failed null');
    rerender(page(2));
    await wait(14_000);
    rerender(page(3));
    await wait(14_000);
    expect(both()).toEqual([1, 1]);
    down = false;
    await wait(1_500);
    expect(both()).toEqual([2, 2]);
    expect(screen.getAllByRole('button').map((part) => part.textContent)).toEqual(Array(3).fill('ready stale'));
  });

  it('asks at once when the person tries again', async () => {
    render(page(1));
    await wait(1_000);
    down = false;
    fireEvent.click(screen.getByRole('button'));
    await wait(0);
    expect(both()).toEqual([2, 1]);
    expect(screen.getByRole('button').textContent).toBe('ready null');
  });

  it('keeps the facts of before when a later read fails, and does not ask for each part that mounts', async () => {
    down = false;
    const { rerender } = render(page(1));
    await wait(11_000);
    expect(both()).toEqual([1, 1]);
    down = true;
    await act(async () => { await client.invalidateQueries(); });
    expect(both()).toEqual([2, 2]);
    rerender(page(3));
    await wait(29_000);
    expect(both()).toEqual([2, 2]);
    expect(screen.getAllByRole('button')[2]!.textContent).toBe('ready stale');
    await wait(1_500);
    expect(both()).toEqual([3, 3]);
  });
});

describe('useSequenceChoices', () => {
  it('reads the choices of the named project only when it is asked to', async () => {
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ choices: [{ issueId: 'MIN-1', title: 'One' }] }), { status: 200 }));
    function Choices({ open }: { open: boolean }) {
      const choices = useSequenceChoices('mind your now', open);
      return <p>{choices.state} {choices.data?.map((entry) => entry.title)}</p>;
    }
    const view = (open: boolean) => <QueryClientProvider client={client}><Choices open={open} /></QueryClientProvider>;
    const { rerender } = render(view(false));
    await wait(0);
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(view(true));
    await wait(0);
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual(['/api/backlog/sequence?project=mind%20your%20now&choices=1']);
    expect(screen.getByText('ready One')).toBeTruthy();
  });
});
