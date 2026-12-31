/** PAN-6033 WI-10a — Simple Needs you lists every card, in order, never truncated. */
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SimpleNeedsYouCard } from '../../lib/simple/needsYouCards';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { renderWithStarts as render } from './__tests__/renderWithStarts';
import { makeActions } from './__tests__/sheetFixtures';
import { NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../../lib/needsYouPush';
import { SimpleNeedsYouSection } from './SimpleNeedsYouSection';

vi.mock('../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => makeActions() }));

afterEach(cleanup);

function card(key: string, since?: string): SimpleNeedsYouCard {
  return {
    item: { key, kind: 'decision', title: `Decision ${key}`, ask: 'Pick one', open: vi.fn(), since },
    derivation: undefined,
    card: 'item',
    title: `Decision ${key}`,
  };
}

describe('SimpleNeedsYouSection', () => {
  it('does not say that nothing needs you while that is not known yet (PAN-7255)', () => {
    useNeedsYouPush.setState({ gaps: { waiting: ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, name: key.toUpperCase() })), failed: [{ key: 'x', name: 'X' }], old: [], unreadable: [] } });
    render(<SimpleNeedsYouSection cards={[]} onOpenIssue={vi.fn()} />);
    expect(screen.getByTestId('needs-you-gap')).toHaveTextContent('Not complete: still reading A, B, C and 2 more; could not read X.');
    expect(screen.getByText('Nothing known needs you right now.')).toBeInTheDocument();
    expect(screen.queryByText(SIMPLE_STRINGS.home.nothingNeedsYou)).toBeNull();
    useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS });
  });

  it('makes the name of a project that could not be checked a button (PAN-7746)', () => {
    useNeedsYouPush.setState({ gaps: { ...NO_ISSUE_STATE_GAPS, unreadable: [{ key: 'orca', name: 'orca' }] } });
    render(<SimpleNeedsYouSection cards={[]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'orca' }));
    expect(window.location.pathname).toBe('/command-deck/orca');
    useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS });
    window.history.pushState({}, '', '/');
  });

  it('renders every card in order with no Show more', () => {
    render(<SimpleNeedsYouSection cards={[card('decision:a'), card('decision:b'), card('decision:c')]} onOpenIssue={vi.fn()} />);
    const keys = screen.getAllByTestId('simple-needs-you-card').map((el) => el.getAttribute('data-needs-you-key'));
    expect(keys).toEqual(['decision:a', 'decision:b', 'decision:c']);
    expect(screen.queryByRole('button', { name: /Show/ })).not.toBeInTheDocument();
    expect(document.getElementById('home-needs')).not.toBeNull();
  });

  it('says how long an item waits (PAN-8034)', () => {
    render(<SimpleNeedsYouSection cards={[card('decision:a', new Date(Date.now() - 8 * 60_000).toISOString())]} onOpenIssue={vi.fn()} />);
    expect(screen.getByTestId('simple-needs-you-card')).toHaveTextContent('8m ago');
  });

  it('shows the empty state when nothing needs you', () => {
    render(<SimpleNeedsYouSection cards={[]} onOpenIssue={vi.fn()} />);
    expect(screen.getByText(SIMPLE_STRINGS.home.nothingNeedsYou)).toBeInTheDocument();
    expect(document.getElementById('home-needs')).not.toBeNull();
  });
});
