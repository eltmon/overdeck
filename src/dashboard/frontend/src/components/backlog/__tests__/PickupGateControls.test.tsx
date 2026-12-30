import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

import { usePlanDialog } from '../../../lib/planDialogStore';
import { PickupGateControls, pickupStageFor, type PickupStage } from '../PickupGateControls';

interface StateOverrides {
  ready?: boolean; planned?: boolean; parked?: boolean; blocksMain?: boolean; vetoed?: boolean;
  released?: boolean; objection?: boolean; inPipeline?: boolean; inSequence?: boolean;
  gate?: 'auto' | 'promote' | 'vetoed'; rank?: number | null;
}

function state(overrides: StateOverrides = {}) {
  const { inSequence = false, rank, gate = 'auto', ...flags } = overrides;
  return {
    issueId: 'PAN-1',
    state: {
      ready: false, planned: false, parked: false, vetoed: gate === 'vetoed', blocksMain: false,
      inPipeline: false, released: false, objection: false, gate,
      ...flags,
    },
    gate,
    planning: null,
    inSequence,
    ...(rank !== undefined ? { rank } : {}),
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(issueState: ReturnType<typeof state> | null, status = 200) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') return jsonResponse({ success: true });
    if (url.startsWith('/api/backlog/issue-state')) return jsonResponse(issueState ?? {}, status);
    return jsonResponse({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderControls(props: {
  variant?: 'full' | 'strip'; stage?: PickupStage; host?: 'issue' | 'backlog';
  onOpenIssueBrowser?: (issueId: string) => void; onReadPlan?: () => void;
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PickupGateControls issueId="PAN-1" {...props} />
    </QueryClientProvider>,
  );
}

function labelPosts(fetchMock: ReturnType<typeof stubFetch>) {
  return postsTo(fetchMock, '/api/backlog/sequence/labels');
}

function postsTo(fetchMock: ReturnType<typeof stubFetch>, url: string) {
  return fetchMock.mock.calls
    .filter(([input, init]) => String(input) === url && init?.method === 'POST')
    .map(([, init]) => String(init?.body));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('pickupStageFor', () => {
  it.each<[string | undefined, PickupStage]>([
    ['backlog', 'open'],
    ['parked', 'open'],
    ['planned', 'open'],
    ['working', 'picked-up'],
    ['in-review', 'picked-up'],
    ['changes-requested', 'picked-up'],
    ['ready', 'picked-up'],
    ['merged', 'finished'],
    ['closed', 'finished'],
    [undefined, 'open'],
  ])('pickupStageFor maps derived states: %s -> %s', (derived, stage) => {
    expect(pickupStageFor(derived)).toBe(stage);
  });
});

describe('PickupGateControls', () => {
  it.each<[string, StateOverrides, string]>([
    ['notready', {}, 'The Flywheel will not pick this up: it is not marked ready.'],
    ['needsplan', { ready: true }, 'Not pickable yet: it has no plan.'],
    ['needsrelease', { ready: true, planned: true }, 'Not pickable yet: the plan waits for your release.'],
    ['pickable', { ready: true, planned: true, released: true, inSequence: true, rank: 3 }, 'The Flywheel picks it up in its turn. It is rank 3 in the queue.'],
    ['parked', { ready: true, parked: true }, 'Parked. The Flywheel skips it until you unpark it.'],
    ['vetoed', { ready: true, gate: 'vetoed', inSequence: true }, 'Vetoed. The Flywheel never plans or starts it.'],
    ['objection', { ready: true, objection: true }, 'Held. The planner objected and waits for your decision.'],
  ])('shows the verdict for each status: %s', async (key, overrides, verdict) => {
    stubFetch(state(overrides));
    renderControls();
    expect(await screen.findByTestId('pickup-verdict')).toHaveTextContent(verdict);
    expect(screen.getByTestId('pickup-panel')).toHaveAttribute('data-status', key);
    expect(screen.queryByTestId('drawer-pickup-strip')).toBeNull();
  });

  it('shows why Unpark did not work, and the Park switch is on again (PAN-7962)', async () => {
    const parked = state({ ready: true, parked: true });
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'POST' ? jsonResponse({ error: 'PAN-1 stays parked: why' }, 409) : jsonResponse(parked)));
    renderControls();
    const park = await screen.findByRole('switch', { name: 'Park' });
    expect(park).toBeChecked();
    fireEvent.click(park);
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('PAN-1 stays parked: why'));
    await waitFor(() => expect(park).toBeChecked());
  });

  it('offers one "Plan and start…" button when there is no plan, which opens the plan window (PAN-8025)', async () => {
    const fetchMock = stubFetch(state({ ready: true }));
    usePlanDialog.setState({ planDialogIssue: null });
    renderControls();
    fireEvent.click(await screen.findByRole('button', { name: 'Plan and start…' }));
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
    expect(screen.queryByRole('button', { name: /Plan automatically|Plan with me/ })).toBeNull();
    expect(postsTo(fetchMock, '/api/issues/PAN-1/start-planning')).toEqual([]);
  });

  it('offers Release when planned and not released, and Recall when released', async () => {
    const fetchMock = stubFetch(state({ ready: true, planned: true }));
    const { unmount } = renderControls();
    const release = await screen.findByRole('button', { name: 'Release' });
    expect(release).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Recall' })).toBeNull();
    fireEvent.click(release);
    await waitFor(() => expect(labelPosts(fetchMock)).toEqual([JSON.stringify({ issueId: 'PAN-1', released: true })]));
    unmount();

    const fetchReleased = stubFetch(state({ ready: true, planned: true, released: true }));
    renderControls();
    const recall = await screen.findByRole('button', { name: 'Recall' });
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull();
    fireEvent.click(recall);
    await waitFor(() => expect(labelPosts(fetchReleased)).toEqual([JSON.stringify({ issueId: 'PAN-1', released: false })]));
  });

  it('disables Release while there is no plan', async () => {
    stubFetch(state({ ready: true }));
    renderControls();
    expect(await screen.findByRole('button', { name: 'Release' })).toBeDisabled();
  });

  it('does not offer Release or Recall once an agent has the issue', async () => {
    stubFetch(state({ ready: true, planned: true }));
    renderControls({ stage: 'picked-up' });
    expect(await screen.findByTestId('pickup-verdict')).toHaveTextContent('Picked up. An agent has it.');
    expect(screen.getByText('Ready, planned and released no longer apply.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Recall' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Blocks main' })).toBeInTheDocument();
  });

  it('shows only the verdict for a finished issue', async () => {
    stubFetch(state({ ready: true, planned: true, released: true }));
    renderControls({ stage: 'finished' });
    const panel = await screen.findByTestId('pickup-panel');
    expect(screen.getByTestId('pickup-verdict')).toHaveTextContent('Merged. There is nothing left to pick up.');
    expect(within(panel).queryAllByRole('button')).toHaveLength(0);
    expect(within(panel).queryAllByRole('switch')).toHaveLength(0);
  });

  it('sends promote and vetoed for First and Never', async () => {
    const fetchMock = stubFetch(state({ ready: true, planned: true, inSequence: true }));
    renderControls();
    fireEvent.click(await screen.findByRole('button', { name: 'First' }));
    await waitFor(() => expect(postsTo(fetchMock, '/api/backlog/sequence/gate')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Never' }));
    await waitFor(() => expect(postsTo(fetchMock, '/api/backlog/sequence/gate')).toEqual([
      JSON.stringify({ issueId: 'PAN-1', gate: 'promote' }),
      JSON.stringify({ issueId: 'PAN-1', gate: 'vetoed' }),
    ]));
  });

  it('disables Its turn when the issue is not ranked', async () => {
    stubFetch(state({ ready: true, inSequence: false }));
    renderControls();
    const group = await screen.findByRole('group', { name: 'Its turn' });
    for (const button of within(group).getAllByRole('button')) expect(button).toBeDisabled();
    expect(screen.getByTestId('pickup-turn-hint')).toHaveTextContent('Not ranked yet. You can set its turn after the next sequencer pass.');
  });

  it('has no planning mode control', async () => {
    stubFetch(state({ ready: true, planned: true, inSequence: true }));
    renderControls();
    await screen.findByTestId('pickup-panel');
    for (const name of [/^skip$/i, /^auto$/i, /interactive/i]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('says what Blocks main does', async () => {
    stubFetch(state());
    renderControls();
    expect(await screen.findByText('Its pull request merges on its own. It does not wait for a merge batch.')).toBeInTheDocument();
    expect(screen.getByText('When it merges')).toBeInTheDocument();
  });

  it('dismisses an objection, and parks on an objection', async () => {
    const onOpenIssueBrowser = vi.fn();
    const fetchMock = stubFetch(state({ ready: true, objection: true }));
    const { unmount } = renderControls({ onOpenIssueBrowser });
    expect(await screen.findByText('The planner thinks this work should not be done as written. It wrote why on the issue.')).toBeInTheDocument();
    expect(screen.getByText('No plan. The planner objected instead.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Read the objection' }));
    expect(onOpenIssueBrowser).toHaveBeenCalledWith('PAN-1');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss it' }));
    await waitFor(() => expect(labelPosts(fetchMock)).toEqual([JSON.stringify({ issueId: 'PAN-1', objection: false })]));
    unmount();

    const fetchPark = stubFetch(state({ ready: true, objection: true }));
    renderControls();
    fireEvent.click(await screen.findByRole('button', { name: 'Park the issue' }));
    await waitFor(() => expect(labelPosts(fetchPark)).toEqual([
      JSON.stringify({ issueId: 'PAN-1', objection: false }),
      JSON.stringify({ issueId: 'PAN-1', parked: true }),
    ]));
  });

  it('makes Release the filled button on the backlog host only', async () => {
    stubFetch(state({ ready: true, planned: true }));
    const { unmount } = renderControls({ host: 'backlog' });
    expect(await screen.findByRole('button', { name: 'Release' })).toHaveClass('bg-primary');
    unmount();

    stubFetch(state({ ready: true, planned: true }));
    renderControls({ host: 'issue' });
    expect(await screen.findByRole('button', { name: 'Release' })).not.toHaveClass('bg-primary');
  });

  it('strip: shows one Pickup chip with the status label and no switches', async () => {
    stubFetch(state({ ready: true, planned: true }));
    renderControls({ variant: 'strip' });
    const chip = await screen.findByTestId('pickup-chip');
    expect(screen.getAllByTestId('pickup-chip')).toHaveLength(1);
    expect(chip).toHaveTextContent('Needs release');
    expect(chip).toHaveAttribute('title', 'Not pickable yet: the plan waits for your release.');
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
  });

  it('strip: opens the panel in a popover and closes it on Escape, returning focus to the chip', async () => {
    stubFetch(state());
    renderControls({ variant: 'strip' });
    const chip = await screen.findByTestId('pickup-chip');
    fireEvent.click(chip);
    const popover = screen.getByTestId('pickup-strip-popover');
    expect(popover).toHaveAttribute('aria-label', 'Pickup');
    expect(within(popover).getByText('It needs all three')).toBeInTheDocument();
    expect(within(popover).getAllByRole('switch').length).toBeGreaterThan(0);
    fireEvent.keyDown(popover, { key: 'Escape' });
    expect(screen.queryByTestId('pickup-strip-popover')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('pickup-chip')));
  });

  it('strip: Escape on the chip closes the popover and is marked handled', async () => {
    stubFetch(state());
    renderControls({ variant: 'strip' });
    const chip = await screen.findByTestId('pickup-chip');
    fireEvent.click(chip);
    expect(screen.getByTestId('pickup-strip-popover')).toBeInTheDocument();
    const event = createEvent.keyDown(chip, { key: 'Escape' });
    fireEvent(chip, event);
    expect(screen.queryByTestId('pickup-strip-popover')).toBeNull();
    expect(event.defaultPrevented).toBe(true);
  });

  it('strip: after pickup shows the quiet Pickup button, and Blocks main only when the label is on', async () => {
    stubFetch(state({ ready: true, planned: true, released: true }));
    const { unmount } = renderControls({ variant: 'strip', stage: 'picked-up' });
    const quiet = await screen.findByTestId('pickup-chip');
    expect(quiet).toHaveTextContent('Pickup');
    expect(quiet).toHaveAttribute('title', 'Pickup settings');
    expect(screen.queryByTestId('pickup-blocks-main')).toBeNull();
    unmount();

    stubFetch(state({ ready: true, planned: true, released: true, blocksMain: true }));
    renderControls({ variant: 'strip', stage: 'picked-up' });
    expect(await screen.findByTestId('pickup-blocks-main')).toHaveTextContent('Blocks main');
    fireEvent.click(screen.getByTestId('pickup-chip'));
    const popover = screen.getByTestId('pickup-strip-popover');
    expect(within(popover).queryByRole('button', { name: 'Release' })).toBeNull();
    expect(within(popover).getByRole('switch', { name: 'Blocks main' })).toHaveAttribute('aria-checked', 'true');
  });

  it('strip: renders nothing for a finished issue and does not fetch', () => {
    const fetchMock = stubFetch(state());
    const { container } = renderControls({ variant: 'strip', stage: 'finished' });
    expect(container.innerHTML).toBe('');
    expect(fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/backlog/issue-state'))).toEqual([]);
  });

  it('a planned issue whose workspace exists is not in flight', async () => {
    // No derived state in the store: the stage comes from it (D-14), never from inPipeline.
    stubFetch(state({ ready: true, planned: true, inPipeline: true }));
    renderControls({ variant: 'strip' });
    const chip = await screen.findByTestId('pickup-chip');
    expect(chip).toHaveTextContent('Needs release');
    fireEvent.click(chip);
    expect(within(screen.getByTestId('pickup-strip-popover')).getByRole('button', { name: 'Release' })).toBeEnabled();
  });

  it('strip: an objection shows on the chip and the panel offers the decision', async () => {
    stubFetch(state({ ready: true, objection: true }));
    renderControls({ variant: 'strip' });
    const chip = await screen.findByTestId('pickup-chip');
    expect(chip).toHaveTextContent('Objection');
    fireEvent.click(chip);
    expect(within(screen.getByTestId('pickup-strip-popover')).getByRole('button', { name: 'Dismiss it' })).toBeInTheDocument();
  });

  it('strip: shows only the quiet button when the state fails to load', async () => {
    stubFetch(null, 500);
    renderControls({ variant: 'strip' });
    const chip = await screen.findByTestId('pickup-chip');
    expect(chip).toHaveAttribute('title', 'Pickup state unavailable');
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    fireEvent.click(chip);
    expect(within(screen.getByTestId('pickup-strip-popover')).getByText('Error: HTTP 500')).toBeInTheDocument();
  });
});
