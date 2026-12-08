import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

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

  it('offers Plan automatically and Plan with me when there is no plan', async () => {
    const fetchMock = stubFetch(state({ ready: true }));
    renderControls();
    fireEvent.click(await screen.findByRole('button', { name: 'Plan automatically' }));
    await waitFor(() => expect(postsTo(fetchMock, '/api/issues/PAN-1/start-planning')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Plan with me' }));
    await waitFor(() => expect(postsTo(fetchMock, '/api/issues/PAN-1/start-planning')).toEqual([
      JSON.stringify({ auto: true, autoStart: false }),
      JSON.stringify({ auto: false, autoStart: false }),
    ]));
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

  it('strip shows Release for a planned, unreleased issue and posts released: true', async () => {
    const fetchMock = stubFetch(state({ planned: true }));
    renderControls({ variant: 'strip' });
    fireEvent.click(await screen.findByTestId('pickup-strip-release'));
    await waitFor(() => expect(labelPosts(fetchMock)).toEqual([JSON.stringify({ issueId: 'PAN-1', released: true })]));
  });

  it('strip shows Released and Recall for a released issue and posts released: false', async () => {
    const fetchMock = stubFetch(state({ planned: true, released: true }));
    renderControls({ variant: 'strip' });
    expect(await screen.findByTestId('pickup-strip-released')).toHaveTextContent('Released');
    expect(screen.queryByTestId('pickup-strip-release')).toBeNull();
    fireEvent.click(screen.getByTestId('pickup-strip-recall'));
    await waitFor(() => expect(labelPosts(fetchMock)).toEqual([JSON.stringify({ issueId: 'PAN-1', released: false })]));
  });

  it('strip shows no plan control for an unplanned issue', async () => {
    stubFetch(state());
    renderControls({ variant: 'strip' });
    expect(await screen.findByTestId('drawer-pickup-strip')).toBeInTheDocument();
    expect(screen.queryByTestId('pickup-strip-release')).toBeNull();
    expect(screen.queryByTestId('pickup-strip-recall')).toBeNull();
    expect(screen.queryByTestId('pickup-strip-objection')).toBeNull();
  });

  it('strip at stage picked-up shows the chips and no plan control', async () => {
    stubFetch(state({ planned: true }));
    renderControls({ variant: 'strip', stage: 'picked-up' });
    expect(await screen.findByTestId('pickup-strip-ready')).toBeInTheDocument();
    expect(screen.getByTestId('pickup-strip-blocksMain')).toBeInTheDocument();
    expect(screen.getByTestId('pickup-strip-parked')).toBeInTheDocument();
    expect(screen.getByTestId('pickup-strip-more')).toBeInTheDocument();
    expect(screen.queryByTestId('pickup-strip-release')).toBeNull();
  });

  it('strip toggles Ready through the labels route', async () => {
    const fetchMock = stubFetch(state());
    renderControls({ variant: 'strip' });
    const chip = await screen.findByTestId('pickup-strip-ready');
    expect(chip).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(chip);
    await waitFor(() => expect(labelPosts(fetchMock)).toEqual(['{"issueId":"PAN-1","ready":true}']));
    expect(screen.getByTestId('pickup-strip-ready')).toHaveAttribute('aria-checked', 'true');
  });

  it('strip shows the Objection chip instead of Release and opens the full controls', async () => {
    stubFetch(state({ planned: true, objection: true }));
    renderControls({ variant: 'strip' });
    fireEvent.click(await screen.findByTestId('pickup-strip-objection'));
    expect(screen.queryByTestId('pickup-strip-release')).toBeNull();
    expect(within(screen.getByTestId('pickup-strip-popover')).getByRole('button', { name: 'Dismiss it' })).toBeInTheDocument();
  });

  it('the sliders button opens the full controls and Escape closes them', async () => {
    stubFetch(state());
    renderControls({ variant: 'strip' });
    fireEvent.click(await screen.findByTestId('pickup-strip-more'));
    const popover = screen.getByTestId('pickup-strip-popover');
    expect(within(popover).getByText('It needs all three')).toBeInTheDocument();
    fireEvent.keyDown(popover, { key: 'Escape' });
    expect(screen.queryByTestId('pickup-strip-popover')).toBeNull();
  });

  it('Escape on the sliders button closes the popover and is marked handled', async () => {
    stubFetch(state());
    renderControls({ variant: 'strip' });
    const more = await screen.findByTestId('pickup-strip-more');
    fireEvent.click(more);
    expect(screen.getByTestId('pickup-strip-popover')).toBeInTheDocument();
    const event = createEvent.keyDown(more, { key: 'Escape' });
    fireEvent(more, event);
    expect(screen.queryByTestId('pickup-strip-popover')).toBeNull();
    expect(event.defaultPrevented).toBe(true);
  });

  it('strip at stage finished renders nothing and does not request the issue state', () => {
    const fetchMock = stubFetch(state());
    const { container } = renderControls({ variant: 'strip', stage: 'finished' });
    expect(container.innerHTML).toBe('');
    expect(fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/backlog/issue-state'))).toEqual([]);
  });

  it('strip renders only the sliders button when the state fails to load', async () => {
    stubFetch(null, 500);
    renderControls({ variant: 'strip' });
    const more = await screen.findByTestId('pickup-strip-more');
    expect(more).toHaveAttribute('title', 'Pickup state unavailable');
    expect(screen.queryByTestId('pickup-strip-ready')).toBeNull();
    fireEvent.click(more);
    expect(within(screen.getByTestId('pickup-strip-popover')).getByText('Error: HTTP 500')).toBeInTheDocument();
  });
});
