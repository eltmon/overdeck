/** PAN-8031: God View opens an issue in the drawer over the page; it has no panel of its own. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDrawerHost } from '../../../../lib/openIssue';
import { useDashboardStore } from '../../../../lib/store';
import type { ConfluenceData, ConfluenceOrb } from '../useConfluenceData';
import { GodViewConfluence } from '../GodViewConfluence';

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
  GodViewSidebar: ({ onIssueSelect }: { onIssueSelect?: (issueId: string) => void }) => (
    <button type="button" onClick={() => onIssueSelect?.('PAN-9999')}>Feed row without an orb</button>
  ),
}));

const data = {
  orbs: [{ id: 'PAN-3447' } as unknown as ConfluenceOrb],
  hookStream: { entries: [], eventsPerMin: 0 },
  meta: { conversations: 0, mergeQ: 0, roleCounts: {} },
} as unknown as ConfluenceData;

const drawerIssue = () => useDashboardStore.getState().drawer.issueId;
const ring = () => screen.getByLabelText('Stubbed river canvas').getAttribute('data-selected-id');
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

function renderConfluence() {
  return render(<GodViewConfluence data={data} helpOpen={false} onHelpOpenChange={vi.fn()} onToggleFullscreen={vi.fn()} />);
}

/** happy-dom has no full screen. */
function fullscreen(exitFullscreen: () => Promise<void>) {
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.body });
  Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen });
}

let removeHost: () => void;
beforeEach(() => {
  window.history.replaceState({}, '', '/god-view');
  removeHost = registerDrawerHost();
});
afterEach(() => {
  act(() => useDashboardStore.getState().closeIssue());
  removeHost();
  Reflect.deleteProperty(document, 'fullscreenElement');
  Reflect.deleteProperty(document, 'exitFullscreen');
});

describe('God View opens the drawer', () => {
  it.each([
    ['an orb', 'Orb hit', 'PAN-3447'],
    ['a feed row, also without an orb', 'Feed row without an orb', 'PAN-9999'],
  ])('from %s', (_name, button, issueId) => {
    renderConfluence();
    click(button);
    expect(drawerIssue()).toBe(issueId);
  });

  it('not from the empty canvas', () => {
    renderConfluence();
    click('Canvas miss');
    expect(drawerIssue()).toBeNull();
  });

  it('marks the orb of the open drawer, whoever opened it, until the drawer closes', () => {
    renderConfluence();
    expect(ring()).toBe('');
    click('Orb hit');
    expect(ring()).toBe('PAN-3447');
    act(() => useDashboardStore.getState().openIssue('pan-3448'));
    expect(ring()).toBe('PAN-3448');
    act(() => useDashboardStore.getState().closeIssue());
    expect(ring()).toBe('');
  });

  it('after full screen has ended, because the drawer is outside of it', async () => {
    let left = () => {};
    fullscreen(() => new Promise((resolve) => { left = resolve; }));
    renderConfluence();
    click('Orb hit');
    await act(async () => {});
    expect(drawerIssue()).toBeNull();
    await act(async () => left());
    expect(drawerIssue()).toBe('PAN-3447');
  });

  it('also when leaving full screen fails', async () => {
    fullscreen(() => Promise.reject(new TypeError('not allowed')));
    renderConfluence();
    click('Orb hit');
    await waitFor(() => expect(drawerIssue()).toBe('PAN-3447'));
  });
});

it('publishes the production orb set for debugging and cleans it up on unmount', () => {
  const { unmount } = renderConfluence();

  expect(window.__orbs).toBe(data.orbs);
  unmount();
  expect(window.__orbs).toBeUndefined();
});
