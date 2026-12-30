/** PAN-8032: "Plan ahead" in the Actions menu. It took over the cases of the pickup panel (PAN-6327). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json' })),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { useMenuOpen } from '../../lib/menuOpenState';
import { usePlanDialog } from '../../lib/planDialogStore';
import { useDashboardStore } from '../../lib/store';
import type { Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import { IssueActionMenu } from './IssueActionMenu';

let facts: Record<string, unknown>;
let inSequence: boolean;
let readStatus: number;
let reads: number;
let posts: Array<{ url: string; body: unknown }>;
let answerPost: () => Response;

function setIssue(state: string) {
  useDashboardStore.setState({
    issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'One', status: 'Todo', state: 'todo', priority: 2, labels: [], url: 'https://example.test/1', createdAt: '', updatedAt: '', hasPlan: true, hasTasks: true } as unknown as Issue],
    agentsById: {}, backendPanesById: {},
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state } },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
}

function show(count = 1) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        {Array.from({ length: count }, (_, at) => <IssueActionMenu key={at} issueId={`PAN-${at + 1}`} mode="next-step" planAhead />)}
      </DialogProvider>
    </QueryClientProvider>,
  );
}
const openMenu = () => fireEvent.click(screen.getAllByTestId('issue-action-overflow-button')[0]!);
const group = () => screen.getByTestId('issue-action-overflow-menu').querySelector<HTMLElement>('[data-issue-action-section="planAhead"]');
/** The items of this group that are not of the registry. */
const items = () => [...(group()?.querySelectorAll('[data-testid^="plan-ahead-"]') ?? [])].map((item) => item.textContent);
async function opened() {
  openMenu();
  await waitFor(() => expect(screen.queryByText('Reading…')).toBeNull());
  return within(group()!);
}

beforeEach(() => {
  facts = { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' };
  inSequence = true;
  readStatus = 200;
  reads = 0;
  posts = [];
  answerPost = () => Response.json({ status: 'ok' });
  useMenuOpen.setState({ openMenuKey: null });
  setIssue('planned');
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return answerPost();
    }
    if (url.startsWith('/api/backlog/issue-state')) {
      reads += 1;
      return Response.json({ issueId: 'PAN-1', state: facts, gate: facts.gate, planning: null, inSequence }, { status: readStatus });
    }
    if (url.startsWith('/api/orders')) return Response.json({ books: [] });
    return Response.json({});
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('PlanAheadItems', () => {
  it('has every setting of an open planned issue, with "Add to order book"', async () => {
    show();
    const menu = await opened();
    expect(menu.getByText('Plan ahead')).toBeInTheDocument();
    expect(items()).toEqual(['Release, start in its turn', 'Ready to be picked up', 'Park', 'Its turn', 'Plan again…', 'Blocks main']);
    fireEvent.click(menu.getByTestId('plan-ahead-turn'));
    expect(within(menu.getByRole('group', { name: 'Its turn' })).getAllByRole('menuitemradio').map((item) => [item.textContent, item.getAttribute('aria-checked')])).toEqual([['In order', 'true'], ['First', 'false'], ['Never', 'false']]);
    expect(await menu.findByTestId('issue-action-addToOrderBook')).toBeInTheDocument();
    expect(posts).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, string, Record<string, unknown>, string]>([
    ['releases', {}, 'plan-ahead-release', { ready: true, released: true }, 'PAN-1 is released and starts in its turn'],
    ['takes the release back', { released: true }, 'plan-ahead-recall', { released: false }, 'The release of PAN-1 is taken back'],
    ['marks ready', { ready: false }, 'plan-ahead-ready', { ready: true }, 'PAN-1 is ready to be picked up'],
    ['marks not ready', {}, 'plan-ahead-ready', { ready: false }, 'PAN-1 is no longer ready to be picked up'],
    ['parks', {}, 'plan-ahead-park', { parked: true }, 'PAN-1 is parked'],
    ['unparks', { parked: true }, 'plan-ahead-unpark', { parked: false }, 'PAN-1 is no longer parked'],
    ['sets blocks main', {}, 'plan-ahead-blocks-main', { blocksMain: true }, 'PAN-1 blocks main and merges on its own'],
    ['clears blocks main', { blocksMain: true }, 'plan-ahead-blocks-main', { blocksMain: false }, 'PAN-1 no longer blocks main'],
  ])('%s with one request, says so, and closes the menu', async (_name, over, item, body, text) => {
    Object.assign(facts, over);
    show();
    fireEvent.click((await opened()).getByTestId(item));
    expect(screen.queryByTestId('issue-action-overflow-menu')).toBeNull();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(text));
    expect(posts).toEqual([{ url: '/api/backlog/sequence/labels', body: { issueId: 'PAN-1', ...body } }]);
  });

  it('offers no release without a plan or for an epic, and none that is already given', async () => {
    facts.planned = false;
    const { unmount } = show();
    await opened();
    expect(items()).toEqual(['Ready to be picked up', 'Park', 'Its turn', 'Blocks main']);
    unmount();
    useMenuOpen.setState({ openMenuKey: null });
    Object.assign(facts, { planned: true, released: true });
    const second = show();
    await opened();
    expect(items().slice(0, 2)).toEqual(['Take back the release', 'Ready to be picked up']);
    second.unmount();
    useMenuOpen.setState({ openMenuKey: null });
    Object.assign(facts, { released: false, epic: true });
    show();
    await opened();
    expect(items()[0]).toBe('Ready to be picked up');
  });

  it('shows the note of a Park below its words (PAN-8053)', async () => {
    answerPost = () => Response.json({ status: 'ok', note: 'A line in parked.md parks it.' });
    show();
    fireEvent.click((await opened()).getByTestId('plan-ahead-park'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('PAN-1 is parked', { description: 'A line in parked.md parks it.' }));
  });

  it('shows why Unpark did not work (PAN-7962)', async () => {
    facts.parked = true;
    answerPost = () => Response.json({ error: 'PAN-1 stays parked: why' }, { status: 409 });
    show();
    fireEvent.click((await opened()).getByTestId('plan-ahead-unpark'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('PAN-1 stays parked: why'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each([['auto', 'promote', 'In order', 'PAN-1 starts in order'], ['promote', 'auto', 'First', 'PAN-1 goes first'], ['vetoed', 'auto', 'Never', 'PAN-1 is never picked up']])('sets its turn to %s', async (gate, before, label, text) => {
    facts.gate = before;
    show();
    const menu = await opened();
    fireEvent.click(menu.getByTestId('plan-ahead-turn'));
    fireEvent.click(menu.getByRole('menuitemradio', { name: label }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(text));
    expect(posts).toEqual([{ url: '/api/backlog/sequence/gate', body: { issueId: 'PAN-1', gate } }]);
  });

  it('shows why a turn was refused', async () => {
    answerPost = () => Response.json({ error: 'issue PAN-1 not found in sequence' }, { status: 409 });
    show();
    const menu = await opened();
    fireEvent.click(menu.getByTestId('plan-ahead-turn'));
    fireEvent.click(menu.getByTestId('plan-ahead-turn-promote'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('issue PAN-1 not found in sequence'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('cannot set the turn of an issue that is not ranked, and says why', async () => {
    inSequence = false;
    show();
    const turn = (await opened()).getByTestId('plan-ahead-turn');
    expect(turn).toBeDisabled();
    expect(turn).toHaveTextContent('Not ranked yet. You can set its turn after the next sequencer pass.');
  });

  it('opens the plan window with "Plan again…"', async () => {
    usePlanDialog.setState({ planDialogIssue: null });
    show();
    fireEvent.click((await opened()).getByTestId('plan-ahead-plan-again'));
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
    expect(posts).toEqual([]);
  });

  it('has only "Blocks main" for an issue in flight, and nothing for a finished one', async () => {
    setIssue('in-review');
    facts.blocksMain = true;
    const { unmount } = show();
    const menu = await opened();
    expect(items()).toEqual(['Blocks main']);
    expect(menu.getByTestId('plan-ahead-blocks-main')).toHaveAttribute('aria-checked', 'true');
    unmount();
    useMenuOpen.setState({ openMenuKey: null });
    setIssue('merged');
    reads = 0;
    show();
    openMenu();
    expect(group()?.querySelector('[data-testid^="plan-ahead-"]') ?? null).toBeNull();
    expect(reads).toBe(0);
  });

  it('says that the settings could not be read', async () => {
    readStatus = 500;
    show();
    const item = (await opened()).getByTestId('plan-ahead-unread');
    expect(item).toHaveTextContent('Could not read the pickup settings');
    expect(item).toBeDisabled();
  });

  it('reads nothing while no menu is open, however many rows there are', async () => {
    show(12);
    await waitFor(() => expect(screen.getAllByTestId('issue-action-overflow-button')).toHaveLength(12));
    expect(reads).toBe(0);
    await opened();
    expect(reads).toBe(1);
  });
});
