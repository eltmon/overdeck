/** PAN-6033 WI-10a — Needs you lists every card, in order, never truncated. */
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SimpleNeedsYouCard } from '../../../lib/simple/needsYouCards';
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { renderWithStarts as render } from './__tests__/renderWithStarts';
import { blankPlaces, makeActions } from './__tests__/sheetFixtures';
import { NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../../../lib/needsYouPush';
import { writePlaces } from '../../../lib/listPlaces';
import { useHomePlaces, type Placed } from '../useHomePlaces';
import { HomeNeedsYouSection } from './HomeNeedsYouSection';

vi.mock('../../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => makeActions() }));

afterEach(cleanup);

function card(key: string, since?: string): SimpleNeedsYouCard {
  return {
    item: { key, kind: 'decision', title: `Decision ${key}`, ask: 'Pick one', open: vi.fn(), since },
    derivation: undefined,
    card: 'item',
    title: `Decision ${key}`,
  };
}

describe('HomeNeedsYouSection', () => {
  it('does not say that nothing needs you while that is not known yet (PAN-7255)', () => {
    useNeedsYouPush.setState({ gaps: { waiting: ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, name: key.toUpperCase() })), failed: [{ key: 'x', name: 'X' }], old: [], unreadable: [] } });
    render(<HomeNeedsYouSection cards={[]} onOpenIssue={vi.fn()} />);
    expect(screen.getByTestId('needs-you-gap')).toHaveTextContent('Not complete: still reading A, B, C and 2 more; could not read X.');
    expect(screen.getByText('Nothing known needs you right now.')).toBeInTheDocument();
    expect(screen.queryByText(SIMPLE_STRINGS.home.nothingNeedsYou)).toBeNull();
    useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS });
  });

  it('makes the name of a project that could not be checked a button (PAN-7746)', () => {
    useNeedsYouPush.setState({ gaps: { ...NO_ISSUE_STATE_GAPS, unreadable: [{ key: 'orca', name: 'orca' }] } });
    render(<HomeNeedsYouSection cards={[]} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'orca' }));
    expect(window.location.pathname).toBe('/command-deck/orca');
    useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS });
    window.history.pushState({}, '', '/');
  });

  it('renders every card in order with no Show more', () => {
    render(<HomeNeedsYouSection cards={[card('decision:a'), card('decision:b'), card('decision:c')]} onOpenIssue={vi.fn()} />);
    const keys = screen.getAllByTestId('home-needs-you-row').map((el) => el.getAttribute('data-needs-you-key'));
    expect(keys).toEqual(['decision:a', 'decision:b', 'decision:c']);
    expect(screen.queryByRole('button', { name: /Show/ })).not.toBeInTheDocument();
    expect(document.getElementById('home-needs')).not.toBeNull();
  });

  it('says how long an item waits (PAN-8034)', () => {
    render(<HomeNeedsYouSection cards={[card('decision:a', new Date(Date.now() - 8 * 60_000).toISOString())]} onOpenIssue={vi.fn()} />);
    expect(screen.getByTestId('home-needs-you-row')).toHaveTextContent('8m ago');
  });

  it('shows the empty state when nothing needs you', () => {
    render(<HomeNeedsYouSection cards={[]} onOpenIssue={vi.fn()} />);
    expect(screen.getByText(SIMPLE_STRINGS.home.nothingNeedsYou)).toBeInTheDocument();
    expect(document.getElementById('home-needs')).not.toBeNull();
  });

  it('puts the line of a question without a place into the room of a kept row (PAN-8573)', () => {
    writePlaces('home:*', [{ group: 'needs', rows: [{ key: 'decision:old', height: 61, title: 'Release today' }] }, { group: 'merge', rows: [{ key: 'PAN-1', height: 50 }] }], window.innerWidth);
    function Held({ cards }: { cards: SimpleNeedsYouCard[] }) {
      const { placed } = useHomePlaces({
        name: 'home:*', reading: true, needsKnown: false, covered: new Set(), byIdentifier: new Map(), onOpenIssue: vi.fn(),
        groups: [{ group: 'needs', keys: cards.map(({ item }) => item.key), limit: Infinity }, { group: 'merge', keys: ['PAN-1'], limit: 3 }],
      });
      return <HomeNeedsYouSection cards={cards} onOpenIssue={vi.fn()} placed={placed} />;
    }
    const view = render(<Held cards={[]} />);
    expect(screen.getByTestId('home-kept-row')).toHaveTextContent('Release today');
    view.rerender(<Held cards={[card('decision:new')]} />);
    expect(screen.queryByTestId('home-kept-row')).toBeNull();
    const line = screen.getByTestId('needs-you-waiting');
    expect(line.closest<HTMLElement>('[data-place]')).toHaveAttribute('data-place', 'decision:old');
    expect(line.closest<HTMLElement>('[data-place]')!.style.minHeight).toBe('61px');
    localStorage.clear();
  });

  it('keeps its title and says "–" while it has only a blank place, and not that nothing needs you (PAN-8285)', () => {
    render(<HomeNeedsYouSection cards={[]} onOpenIssue={vi.fn()} placed={blankPlaces('needs')} reading />);
    expect(screen.getByRole('region', { name: 'Needs you' })).toHaveTextContent(`Needs you–${SIMPLE_STRINGS.home.needsYouSub}`);
    expect(screen.queryByText(SIMPLE_STRINGS.home.nothingNeedsYou)).toBeNull();
  });

  it('says the true number of what is read, and one line for what has no place yet (PAN-8285)', () => {
    const onShow = vi.fn();
    const asks = (key: string): SimpleNeedsYouCard => { const it = card(key); return { ...it, item: { ...it.item, decision: { id: key, source: 'conversation', label: key, kinds: ['askUserQuestion'], blocking: true } } }; };
    const without = (...keys: string[]): Placed => (group, rows) => ({ ...blankPlaces('needs')(group, rows), lacks: (key) => keys.includes(key) });
    const { rerender } = render(<HomeNeedsYouSection cards={[asks('q:1'), asks('q:2')]} onOpenIssue={vi.fn()} onShow={onShow} placed={without('q:1', 'q:2')} />);
    expect(screen.getByRole('heading', { name: 'Needs you' }).nextSibling).toHaveTextContent(/^2$/);
    fireEvent.click(screen.getByRole('button', { name: '2 questions wait for you · Show' }));
    expect(onShow).toHaveBeenCalledOnce();

    // One of them is drawn, and there is no blank place: the line stands over the subtitle.
    const noBlank: Placed = (group, rows) => ({ ...without('d:2')(group, rows), rows: [rows[0]!], fill: () => null });
    rerender(<HomeNeedsYouSection cards={[asks('q:1'), card('d:2')]} onOpenIssue={vi.fn()} onShow={onShow} placed={noBlank} />);
    expect(screen.getByRole('button', { name: '1 more item waits for you · Show' }).closest('p')).toHaveTextContent(SIMPLE_STRINGS.home.needsYouSub);

    rerender(<HomeNeedsYouSection cards={[asks('q:1')]} onOpenIssue={vi.fn()} onShow={onShow} placed={without('q:1')} reading />);
    expect(screen.queryByTestId('needs-you-waiting')).toBeNull();
  });

  it('says what is still read over the subtitle while the line has no place (PAN-8285)', () => {
    useNeedsYouPush.setState({ firstAnswers: { state: 'reading', reading: [], failed: [] } });
    const placed: Placed = (group, rows) => ({ ...blankPlaces('needs')(group, rows), lacks: (key) => key === ':gap' });
    render(<HomeNeedsYouSection cards={[]} onOpenIssue={vi.fn()} placed={placed} />);
    expect(screen.getByTestId('needs-you-gap')).toHaveTextContent('Still reading what needs you.');
    useNeedsYouPush.setState({ firstAnswers: null });
  });
});
