/** PAN-8032: "Why it waits" in the Overview. It took over the cases of the Backlog page's side panel (PAN-6396). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openIssueFromClick, registerDrawerHost } from '../../../lib/openIssue';
import { READ_AGAIN_MS } from '../../../lib/readAgain';
import { useDashboardStore } from '../../../lib/store';
import { child, guess, inZones, needs, node, ZONES } from '../page/__tests__/fixture';
import { LIVE_DERIVED } from '../page/__tests__/liveShapes';
import type { PickupStage } from '../pickupStatus';
import type { SequenceResponse } from '../sequence';
import { WhyItWaits } from '../WhyItWaits';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json' })) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() } }));

// A-1 is being built. A-2 waits for it, A-3 waits for its area, A-4 is first in line.
const SEQUENCE: SequenceResponse = {
  nodes: [
    node('A-1', { ...inZones('map'), place: null, frees: ['A-2'] }),
    node('A-2', { place: 1, blockers: ['A-1'], wait: { kind: 'blocked-by', blockers: ['A-1'] } }),
    node('A-3', { place: 2, ...inZones('map'), heldZones: [{ zone: 'map', holder: 'A-1' }], wait: { kind: 'zone-busy', zone: 'map', zoneTitle: 'Area map', holder: 'A-1' } }),
    node('A-6', { ...inZones('map'), place: null, takenBack: ['A-1'] }),
    node('A-4', { place: 3, line: 1, frees: ['A-7', 'A-8'], suggestedZones: [{ zone: 'nav', confidence: 0.4 }] }),
    node('A-7', { rank: 2, blockers: ['A-4'] }),
    node('A-8', { blockers: ['A-4'] }),
    node('A-10', { blockers: ['A-4', 'A-1'] }),
    node('A-9', { place: null, isEpic: true, blockers: ['A-1'], state: { epic: true } }),
  ],
  edges: [
    needs('A-1', 'A-2'), guess('A-4', 'A-2'), child('A-9', 'A-3'), needs('A-1', 'A-9'), needs('A-4', 'A-7'), needs('A-4', 'A-8'),
    needs('A-4', 'A-10', { source: 'operator' }), needs('A-1', 'A-10'),
  ],
  zones: ZONES,
  unranked: [{ issueId: 'A-50', title: 'Brand new', isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: { ...node('A-50').state!, planned: false } }],
  autoPickupBacklog: false,
  project: 'demo',
  slots: { inUse: 4, free: 0 },
};

let posts: Array<{ url: string; body: Record<string, unknown> }>;
let reads: string[];
let books: unknown[];
let objection: boolean;
let failing: string[];
let answerPost: () => Response | Promise<Response>;
const readObjection = vi.fn();
let unregister: () => void;

function show(issueId: string, stage: PickupStage = 'open') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><WhyItWaits issueId={issueId} stage={stage} onReadObjection={readObjection} /></QueryClientProvider>);
}
const part = () => within(screen.getByTestId('why-it-waits'));
async function opened(issueId: string, stage?: PickupStage) {
  show(issueId, stage);
  await waitFor(() => expect(part().queryByText('Reading why it waits…')).toBeNull());
  return part();
}
const headings = () => screen.getAllByRole('heading').map((heading) => heading.textContent);

beforeEach(() => {
  posts = [];
  reads = [];
  books = [{ id: 'b1', name: 'December', status: 'ready', phase: 'queued', items: [] }];
  objection = false;
  failing = [];
  answerPost = () => Response.json({ status: 'ok' });
  unregister = registerDrawerHost();
  useDashboardStore.setState({
    issuesRaw: [], agentsById: {}, backendPanesById: {}, bootstrapComplete: true,
    derivedIssueStateByIssueId: { 'A-1': LIVE_DERIVED['A-1'] },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return answerPost();
    }
    reads.push(url);
    if (failing.some((path) => url.startsWith(path))) return Response.json({}, { status: 500 });
    if (url.includes('choices=1')) return Response.json({ choices: ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'].map((issueId) => ({ issueId, title: `Title ${issueId}` })) });
    if (url.startsWith('/api/backlog/sequence')) return Response.json(SEQUENCE);
    if (url.startsWith('/api/backlog/issue-state')) {
      return Response.json({ issueId: 'A-2', gate: 'auto', planning: null, inSequence: true, state: { ...node('A-2').state!, objection } });
    }
    if (url.startsWith('/api/orders')) return Response.json({ books });
    if (url.startsWith('/api/session-trees')) return Response.json({ trees: [] });
    return Response.json([]);
  }));
});

afterEach(() => {
  unregister();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('WhyItWaits: what it says', () => {
  it('names the blocker with its word, and has every part of a ranked issue in order', async () => {
    const why = await opened('A-2');
    expect(headings()).toEqual(['Why it waits', 'Must land first', 'Code areas', 'Order book', 'Its place']);
    expect(why.getByTestId('why-sentences')).toHaveTextContent('A-1 (Building) must land first.');
    expect(why.getByText(/^Number 1 in pickup order\. Why A-2\./)).toBeInTheDocument();
    expect(reads.filter((url) => url.startsWith('/api/backlog/sequence'))).toEqual(['/api/backlog/sequence?issue=A-2']);
  });

  it('names the holder of the code area', async () => {
    expect((await opened('A-3')).getByTestId('why-sentences')).toHaveTextContent('A-1 (Building) comes first in Area map. Only one issue works in a code area at a time.');
  });

  it('says its number in line, who starts when it lands and who also waits, each a way to its issue', async () => {
    const why = await opened('A-4');
    expect(why.getByTestId('why-sentences')).toHaveTextContent('All 4 agent slots are in use, and it is the first to start when one opens.');
    expect(why.getByTestId('why-dependents')).toHaveTextContent('When it lands, A-7 and A-8 can start. A-10 also waits for it.');
    expect(why.getByText(/It moved up because/)).toHaveTextContent('It moved up because A-7 waits for it.');
    fireEvent.click(why.getByRole('link', { name: 'A-10' }));
    expect(useDashboardStore.getState().drawer.issueId).toBe('A-10');
  });

  it('links the issue that must land first', async () => {
    fireEvent.click((await opened('A-2')).getByRole('link', { name: 'A-1' }));
    expect(useDashboardStore.getState().drawer.issueId).toBe('A-1');
  });

  it('has only the sentence and what must land first for an epic', async () => {
    const why = await opened('A-9');
    expect(headings()).toEqual(['Why it waits', 'Must land first']);
    expect(why.getByTestId('why-sentences')).toHaveTextContent('An epic is never started. Its child issues are built instead.');
  });

  it('says that an issue is not ranked yet', async () => {
    const why = await opened('a-50');
    expect(headings()).toEqual(['Why it waits', 'Order book', 'Its place']);
    expect(why.getByText('Not ranked yet. The next pass ranks it.')).toBeInTheDocument();
  });

  it('says that an issue of the active order book has its turn there', async () => {
    books = [{ id: 'b1', name: 'December', status: 'running', phase: 'active', items: [{ issue: 'A-50' }] }];
    const why = await opened('A-50');
    expect(why.getByTestId('why-sentences')).toHaveTextContent('It is in the active order book, December, and its plan is not finished.');
    expect(why.getByText('In December.')).toBeInTheDocument();
  });

  it('says of an issue in flight that the work before it was taken back (PAN-8314)', async () => {
    show('A-6', 'picked-up');
    expect(await screen.findByText('A-1, which came before it, was taken back.')).toBeInTheDocument();
    expect(headings()).toEqual(['What came before it', 'Code areas']);
  });

  it('keeps only the code areas of an issue in flight, and nothing of a finished or unknown one', async () => {
    const view = show('A-1', 'picked-up');
    expect(await screen.findByText('Area map')).toBeInTheDocument();
    expect(headings()).toEqual(['Code areas']);
    view.unmount();
    reads = [];
    const finished = show('A-1', 'finished');
    expect(finished.container).toBeEmptyDOMElement();
    expect(reads).toEqual([]);
    finished.unmount();
    const unknown = show('A-99');
    await waitFor(() => expect(unknown.container).toBeEmptyDOMElement());
  });
});

describe('WhyItWaits: the map', () => {
  it.each<[string, PickupStage]>([['A-2', 'open'], ['A-1', 'picked-up']])('"Show on the map" of %s closes the drawer and goes to the map in its own project', async (issueId, stage) => {
    window.history.replaceState({}, '', '/pipeline');
    openIssueFromClick(issueId);
    show(issueId, stage);
    fireEvent.click(await screen.findByRole('button', { name: 'Show on the map' }));
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
    expect(window.location.pathname + window.location.search).toBe(`/backlog?project=demo&map=${issueId}`);
  });

  it('has no place for an issue that is not ranked', async () => {
    expect((await opened('A-50')).queryByRole('button', { name: 'Show on the map' })).toBeNull();
  });
});

describe('WhyItWaits: the corrections', () => {
  it('confirms and dismisses a guess, without an undo', async () => {
    const why = await opened('A-2');
    fireEvent.click(why.getByTestId('confirm-guess'));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/backlog/sequence/dependency', body: { from: 'A-4', to: 'A-2', action: 'add' } }]));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('A-2 now waits for A-4', undefined));
    fireEvent.click(why.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(posts[1]!.body).toEqual({ from: 'A-4', to: 'A-2', action: 'dismiss' }));
    expect(posts).toHaveLength(2);
  });

  it('rejects a stated dependency without an undo, takes back an own one with an undo', async () => {
    const why = await opened('A-10');
    const [own, stated] = why.getAllByRole('button', { name: 'Not needed' });
    fireEvent.click(own!);
    await waitFor(() => expect(posts[0]!.body).toEqual({ from: 'A-4', to: 'A-10', action: 'remove' }));
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('A-10 no longer waits for A-4', { action: expect.objectContaining({ label: 'Undo' }) }));
    fireEvent.click(stated!);
    await waitFor(() => expect(posts[1]!.body).toEqual({ from: 'A-1', to: 'A-10', action: 'dismiss' }));
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('A-10 no longer waits for A-1', undefined));
  });

  it('reads the issues to choose from only after a press, and adds the chosen one', async () => {
    const why = await opened('A-2');
    expect(reads.some((url) => url.includes('choices'))).toBe(false);
    fireEvent.click(why.getByRole('button', { name: 'Add something it waits for' }));
    expect(await why.findByRole('option', { name: 'A-5 Title A-5' })).toBeInTheDocument();
    expect(reads).toContain('/api/backlog/sequence?project=demo&choices=1');
    const list = why.getByLabelText<HTMLSelectElement>('Add an issue that must land first');
    // Itself, its blocker and its guess are not offered.
    expect([...list.options].map((option) => option.value)).toEqual(['', 'A-3', 'A-5']);
    fireEvent.change(list, { target: { value: 'A-5' } });
    await waitFor(() => expect(posts).toEqual([{ url: '/api/backlog/sequence/dependency', body: { from: 'A-5', to: 'A-2', action: 'add' } }]));
    expect(await why.findByRole('button', { name: 'Add something it waits for' })).toBeInTheDocument();
    expect(toast.success).toHaveBeenLastCalledWith('A-2 now waits for A-5', { action: expect.objectContaining({ label: 'Undo' }) });
  });

  it('shows why a correction was refused, and keeps the list open', async () => {
    const why = await opened('A-2');
    fireEvent.click(why.getByRole('button', { name: 'Add something it waits for' }));
    await why.findByRole('option', { name: 'A-5 Title A-5' });
    answerPost = () => Response.json({ error: 'dependency cycle: A-5 → A-2 → A-5' }, { status: 409 });
    fireEvent.change(why.getByLabelText('Add an issue that must land first'), { target: { value: 'A-5' } });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nothing changed: dependency cycle: A-5 → A-2 → A-5'));
    expect(why.getByLabelText('Add an issue that must land first')).toBeEnabled();
  });

  it('does not claim that nothing changed when the server gives no answer, and reads again', async () => {
    const why = await opened('A-2');
    answerPost = () => Promise.reject(new Error('network'));
    fireEvent.click(why.getByRole('button', { name: 'Not needed' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('may or may not be saved')));
    await waitFor(() => expect(reads.filter((url) => url === '/api/backlog/sequence?issue=A-2')).toHaveLength(2));
  });

  it('takes an issue out of a code area and puts it into another', async () => {
    const why = await opened('A-3');
    expect(why.getByText('From the files in its plan, held by A-1')).toBeInTheDocument();
    fireEvent.click(why.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(posts[0]).toEqual({ url: '/api/backlog/sequence/zone-membership', body: { issueId: 'A-3', zone: 'map', action: 'exclude' } }));
    fireEvent.click(why.getByRole('button', { name: 'Add a code area' }));
    await waitFor(() => expect(why.getByLabelText('Add a code area')).toBeEnabled());
    fireEvent.change(why.getByLabelText('Add a code area'), { target: { value: 'nav' } });
    await waitFor(() => expect(posts[1]!.body).toEqual({ issueId: 'A-3', zone: 'nav', action: 'add' }));
  });

  it('confirms a guessed code area', async () => {
    const why = await opened('A-4');
    expect(why.getByText('Maybe Area nav')).toBeInTheDocument();
    fireEvent.click(why.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(posts[0]!.body).toEqual({ issueId: 'A-4', zone: 'nav', action: 'add' }));
  });

  it.each([['Parallel lane', 'A'], ['One at a time', 'B']])('"%s" adds the issue once to the book of its own project, in lane %s', async (name, lane) => {
    const why = await opened('A-4');
    expect(reads).toContain('/api/orders?project=demo');
    fireEvent.click(why.getByRole('button', { name }));
    fireEvent.click(why.getByRole('button', { name }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('A-4 added to order book December.'));
    expect(posts).toEqual([{ url: '/api/orders/b1/items?project=demo', body: { item: { issue: 'A-4', lane } } }]);
  });
});

describe('WhyItWaits: the objection of the planner', () => {
  beforeEach(() => { objection = true; });

  it('opens the write-up, dismisses it, and parks the issue in one request', async () => {
    const box = within(await (await opened('A-2')).findByTestId('why-it-waits-objection'));
    fireEvent.click(box.getByRole('button', { name: 'Read the objection' }));
    expect(readObjection).toHaveBeenCalledTimes(1);
    fireEvent.click(box.getByRole('button', { name: 'Dismiss it' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('The objection to A-2 is dismissed'));
    await waitFor(() => expect(box.getByRole('button', { name: 'Park the issue' })).toBeEnabled());
    fireEvent.click(box.getByRole('button', { name: 'Park the issue' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('A-2 is parked'));
    expect(posts).toEqual([
      { url: '/api/backlog/sequence/labels', body: { issueId: 'A-2', objection: false } },
      { url: '/api/backlog/sequence/labels', body: { issueId: 'A-2', objection: false, parked: true } },
    ]);
  });

  it('is all that shows for an issue the backlog does not know', async () => {
    show('A-99');
    expect(await screen.findByTestId('why-it-waits-objection')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Reading why it waits…')).toBeNull());
    expect(headings()).toEqual(['Why it waits']);
  });

  it('still shows when the sequence could not be read, and "Try again" asks at once', async () => {
    failing = ['/api/backlog/sequence'];
    show('A-2');
    expect(await screen.findByText('Overdeck could not read why A-2 waits.')).toBeInTheDocument();
    expect(await screen.findByTestId('why-it-waits-objection')).toBeInTheDocument();
    failing = [];
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('why-sentences')).toBeInTheDocument();
  });
});

describe('WhyItWaits: a read that fails', () => {
  it('says so for the order books too, and asks for them again after the pause', async () => {
    vi.useFakeTimers();
    failing = ['/api/orders'];
    show('A-2');
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByText('Overdeck could not read why A-2 waits.')).toBeInTheDocument();
    failing = [];
    await act(async () => { await vi.advanceTimersByTimeAsync(READ_AGAIN_MS); });
    expect(screen.getByTestId('why-sentences')).toBeInTheDocument();
    expect(reads.filter((url) => url.startsWith('/api/orders'))).toHaveLength(2);
  });

  it('names the code areas for an issue in flight', async () => {
    failing = ['/api/backlog/sequence'];
    show('A-1', 'picked-up');
    expect(await screen.findByText('Overdeck could not read the code areas of A-1.')).toBeInTheDocument();
  });
});
