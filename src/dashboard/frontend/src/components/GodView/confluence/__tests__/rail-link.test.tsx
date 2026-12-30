import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../../../lib/store';
import type { ConfluenceData, ConfluenceOrb } from '../useConfluenceData';
import { GodViewConfluence } from '../GodViewConfluence';
import { IssueRail } from '../IssueRail';

vi.mock('../RiverCanvas', () => ({
  RiverCanvas: ({ onSelect, selectedId }: {
    onSelect?: (orb: ConfluenceOrb | null) => void;
    selectedId?: string | null;
  }) => (
    <div aria-label="Stubbed river canvas" data-selected-id={selectedId ?? ''}>
      <button type="button" onClick={() => onSelect?.({ id: 'PAN-3447' } as ConfluenceOrb)}>
        Orb hit
      </button>
      <button type="button" onClick={() => onSelect?.(null)}>
        Canvas miss
      </button>
    </div>
  ),
}));

vi.mock('../useConfluenceChoreography', () => ({
  useConfluenceChoreography: vi.fn(),
  useSweepChoreography: vi.fn(),
}));

vi.mock('../../Sidebar', () => ({
  GodViewSidebar: () => <aside aria-label="Stubbed sidebar" />,
}));

const data = {
  orbs: [{
    id: 'PAN-3447',
    project: 'overdeck',
    role: 'work',
    stage: 'WORK',
    title: 'God View Confluence',
    state: 'active',
    labels: [],
    yieldReason: null,
    warn: null,
    broken: false,
  } as unknown as ConfluenceOrb],
  hookStream: { entries: [], eventsPerMin: 0 },
  meta: { conversations: 0, mergeQ: 0, roleCounts: {} },
} as unknown as ConfluenceData;

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
  useDashboardStore.setState({ issuesRaw: [], derivedIssueStateByIssueId: { 'PAN-3447': { issueId: 'PAN-3447', state: 'in-review' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
});
afterEach(() => vi.unstubAllGlobals());

function renderConfluence() {
  return render(
    <GodViewConfluence
      data={data}
      helpOpen={false}
      onHelpOpenChange={vi.fn()}
      onToggleFullscreen={vi.fn()}
    />,
    { wrapper },
  );
}

describe('Confluence issue drawer link', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/god-view');
  });

  it('opens the in-canvas issue rail for a picked orb without leaving the god view', () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    renderConfluence();

    fireEvent.click(screen.getByRole('button', { name: 'Orb hit' }));

    expect(screen.getByLabelText('Issue rail for PAN-3447')).toBeInTheDocument();
    expect(pushState).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/god-view');
  });

  it('opens the issue only via the rail action button', () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    const dispatchEvent = vi.spyOn(window, 'dispatchEvent');
    renderConfluence();

    fireEvent.click(screen.getByRole('button', { name: 'Orb hit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open issue →' }));

    expect(pushState).toHaveBeenCalledWith({}, '', '/issues/PAN-3447');
    expect(dispatchEvent).toHaveBeenCalledWith(expect.any(PopStateEvent));
  });

  it('keeps the rail while the drawer over it takes the keys (PAN-8027)', () => {
    renderConfluence();
    fireEvent.click(screen.getByRole('button', { name: 'Orb hit' }));
    act(() => useDashboardStore.getState().openIssue('PAN-3447'));
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    fireEvent(window, escape);
    expect(escape.defaultPrevented).toBe(false); // the drawer closes on it
    expect(screen.getByLabelText('Issue rail for PAN-3447')).toBeInTheDocument();
    act(() => useDashboardStore.getState().closeIssue());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByLabelText('Issue rail for PAN-3447')).toBeNull();
  });

  it('closes the rail on canvas miss and on Escape', () => {
    renderConfluence();

    fireEvent.click(screen.getByRole('button', { name: 'Orb hit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Canvas miss' }));
    expect(screen.queryByLabelText('Issue rail for PAN-3447')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Orb hit' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByLabelText('Issue rail for PAN-3447')).not.toBeInTheDocument();
  });

  it('drives the selection ring from the open rail', () => {
    renderConfluence();

    fireEvent.click(screen.getByRole('button', { name: 'Orb hit' }));

    expect(screen.getByLabelText('Stubbed river canvas')).toHaveAttribute('data-selected-id', 'PAN-3447');
  });

  it('drives the selected ring from the current issue route', () => {
    window.history.replaceState({}, '', '/issues/PAN-3447');
    renderConfluence();

    expect(screen.getByLabelText('Stubbed river canvas')).toHaveAttribute('data-selected-id', 'PAN-3447');
  });

  it('publishes the production orb set for debugging and cleans it up on unmount', () => {
    const { unmount } = renderConfluence();

    expect(window.__orbs).toBe(data.orbs);
    unmount();
    expect(window.__orbs).toBeUndefined();
  });

  it('contains no preview issue rail', () => {
    renderConfluence();
    expect(document.querySelector('.confluence-issue-rail')).toBeNull();
  });
});

describe('Confluence issue rail state (PAN-4383, PAN-8028)', () => {
  it('has one chip with the word for the issue, and none for the stage or the orb', () => {
    render(
      <IssueRail
        orb={{ ...data.orbs[0], state: 'needs-you' } as ConfluenceOrb}
        agents={[]}
        entries={[]}
        onClose={vi.fn()}
        onOpenIssue={vi.fn()}
      />,
      { wrapper },
    );

    expect(screen.getByText('In review')).toHaveClass('confluence-rail-chip');
    const chips = [...document.querySelectorAll('.confluence-rail-chip')].map((chip) => chip.textContent);
    expect(chips).toEqual(['In review', 'work', 'overdeck']);
  });

  function failedRail(attention: ConfluenceOrb['attention']) {
    return render(
      <IssueRail
        orb={{ ...data.orbs[0], state: 'failed', attention } as ConfluenceOrb}
        agents={[]}
        entries={[]}
        onClose={vi.fn()}
        onOpenIssue={vi.fn()}
      />,
      { wrapper },
    );
  }

  it('says a stuck failed orb is stuck with unpushed work, in the banner', () => {
    failedRail('stuck');

    expect(screen.getByText('✗ stuck, unpushed work — needs an operator')).toBeInTheDocument();
  });

  it('says an api-error failed orb has an API error, in the banner', () => {
    failedRail('api-error');

    expect(screen.getByText('✗ API error — needs an operator')).toBeInTheDocument();
  });
});
