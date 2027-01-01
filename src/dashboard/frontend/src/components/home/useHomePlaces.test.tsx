/** PAN-8285 — the places of Home: what is drawn, counted and remembered while the page reads. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SimpleIssueDerivation } from '../../lib/simple/derive';
import type { HomeRows } from '../../lib/simple/homeRows';
import { readPlaces, writePlaces, type GroupPlaces } from '../../lib/listPlaces';
import { d } from './sections/__tests__/sheetFixtures';
import { ShowMore } from './sheet/ShowMore';
import { homeGroups, sumOf, useHomePlaces, type HomeGroup, type HomeGroupName, type HomePlaces } from './useHomePlaces';

const NAMES: HomeGroupName[] = ['news', 'needs', 'merge', 'plan', 'filed', 'working', 'paused', 'finished'];
type Known = Partial<Record<HomeGroupName, string[]>>;
interface Props { known: Known; reading?: boolean; issues?: SimpleIssueDerivation[]; covered?: string[]; limit?: number; needsKnown?: boolean }

let places: HomePlaces;
const mounts = vi.fn();
function Row({ id }: { id: string }) {
  return <input ref={(element) => { if (element) mounts(id); }} aria-label={id} />;
}
function Page({ known, reading = true, issues = [], covered = [], limit = 3, needsKnown = false }: Props) {
  const groups = NAMES.map((group): HomeGroup => ({ group, keys: known[group] ?? [], limit }));
  places = useHomePlaces({
    name: 'home:*', reading, needsKnown, groups, covered: new Set(covered), byIdentifier: new Map(issues.map((issue) => [issue.issue.identifier.toLowerCase(), issue])), onOpenIssue: vi.fn(),
  });
  return (
    <div {...places.listProps}>
      {NAMES.map((group) => {
        const { rows, limit: shown, keepLine } = places.placed(group, (known[group] ?? []).map((key) => <Row key={key} id={key} />), limit);
        return <section key={group} data-group={group}><ShowMore rows={rows} limit={shown} keepLine={keepLine} /></section>;
      })}
    </div>
  );
}

/** What stands in a group: `A` its own row, `A=word` the row of an issue that moved, `(A)` a blank place. */
const drawn = (group: HomeGroupName) => [...document.querySelectorAll<HTMLElement>(`[data-group="${group}"] [data-place]`)].map((element) => {
  const key = element.dataset.place!;
  if (element.childNodes.length === 0) return `(${key})`;
  return element.querySelector('input') ? key : `${key}=${element.textContent}`;
});
const remember = (groups: Record<string, string[] | { keys: string[]; more: true }>) => writePlaces('home:*', Object.entries(groups).map(([group, value]): GroupPlaces => {
  const { keys, more } = Array.isArray(value) ? { keys: value, more: undefined } : value;
  return { group, rows: keys.map((key) => ({ key, height: 50 })), ...(more ? { more } : {}) };
}), window.innerWidth);
const step = () => act(() => { vi.advanceTimersByTime(0); });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  mounts.mockClear();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 41 } as DOMRect);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('useHomePlaces', () => {
  it('draws the own row, a plain row with the true word, or a blank place of the same height', () => {
    remember({ merge: ['PAN-3', 'PAN-4'], working: ['PAN-5'] });
    render(<Page known={{ merge: ['PAN-4'], working: ['PAN-3'] }} issues={[d('PAN-3'), d('PAN-4')]} />);
    expect(drawn('merge')).toEqual(['PAN-3=Title PAN-3PAN-3 · BuildingOpen', 'PAN-4']);
    expect(drawn('working')).toEqual(['(PAN-5)']);
    expect([...document.querySelectorAll<HTMLElement>('[data-place]')].map(({ style }) => style.minHeight)).toEqual(['50px', '50px', '50px']);
    expect(screen.getAllByRole('button').map(({ textContent }) => textContent)).toContain('Open');
    expect([places.stateOf('merge').count, places.stateOf('working').count, places.stateOf('plan').count]).toEqual([2, '–', 0]);
    expect(places.hasPlaces).toBe(true);
  });

  it('counts only the rows that are drawn nowhere while the page reads, and then all that are not in their group', () => {
    remember({ merge: ['PAN-3'], working: ['PAN-5'] });
    const known = { merge: ['PAN-8'], working: ['PAN-3'] };
    const view = render(<Page known={known} issues={[d('PAN-3')]} />);
    expect(places.changes).toBe(1);
    view.rerender(<Page known={known} issues={[d('PAN-3')]} reading={false} />);
    expect(places.changes).toBe(2);
  });

  it('counts an issue only in "Needs you" when its question is known, and can put a line in the blank place there', () => {
    remember({ needs: [':empty'], working: ['PAN-5', 'PAN-6'] });
    const known = { needs: ['PAN-5'], working: ['PAN-6'] };
    const issues = [d('PAN-5'), d('PAN-6')];
    const view = render(<Page known={known} issues={issues} />);
    expect(places.stateOf('working').count).toBe(2);
    view.rerender(<Page known={known} issues={issues} needsKnown />);
    expect(places.stateOf('working').count).toBe(1);
    const needs = places.placed('needs', [<Row key="PAN-5" id="PAN-5" />]);
    expect(needs.lacks('PAN-5')).toBe(true);
    render(<div data-testid="filled">{needs.fill(<b>line</b>)}</div>);
    expect(screen.getByTestId('filled').innerHTML).toMatch(/data-place=":empty" style="min-height: 50px;?" class="[^"]*"><b>line/);
    expect(places.placed('working', [<Row key="PAN-6" id="PAN-6" />]).fill(<b />)).toBeNull();
  });

  it('keeps the height of the first draw where nothing is remembered, until the step', () => {
    const heightOf = (key: string) => document.querySelector<HTMLElement>(`[data-place="${key}"]`)!.style.minHeight;
    const view = render(<Page known={{ needs: [':empty'], merge: ['PAN-1'] }} />);
    view.rerender(<Page known={{ needs: ['question:1'], merge: ['PAN-1'] }} reading={false} />);
    expect(drawn('needs')).toEqual(['(:empty)']);
    expect(heightOf(':empty')).toBe('41px');
    step();
    expect(drawn('needs')).toEqual(['question:1']);
    expect(heightOf('PAN-1')).toBe('');
  });

  it('shows the true groups in one step, with the same elements', () => {
    remember({ needs: ['issue:PAN-1'] });
    const view = render(<Page known={{ needs: ['issue:PAN-1'], working: ['PAN-2'] }} />);
    const field = screen.getByLabelText<HTMLInputElement>('issue:PAN-1');
    field.value = 'By area';
    view.rerender(<Page known={{ needs: ['issue:PAN-9', 'issue:PAN-1'], working: ['PAN-2'] }} reading={false} />);
    expect(drawn('needs')).toEqual(['issue:PAN-1']);
    expect(places.stateOf('needs')).toMatchObject({ count: 1, complete: false });
    step();
    expect(drawn('needs')).toEqual(['issue:PAN-9', 'issue:PAN-1']);
    expect(screen.getByLabelText('issue:PAN-1')).toBe(field);
    expect(field.value).toBe('By area');
    expect(places).toMatchObject({ held: false, changes: 0 });
  });

  it('keeps the line of "Show more", with the further rows behind it, and none of them is a change', () => {
    remember({ filed: { keys: ['PAN-1', 'PAN-2'], more: true } });
    const view = render(<Page known={{}} limit={2} />);
    const line = () => document.querySelector('[data-group="filed"] button')!;
    expect(line().parentElement).toHaveClass('invisible');
    view.rerender(<Page known={{ filed: ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4'] }} limit={2} />);
    expect(drawn('filed')).toEqual(['PAN-1', 'PAN-2']);
    expect(line()).toHaveTextContent('Show 2 more');
    expect(line().parentElement).not.toHaveClass('invisible');
    expect([places.stateOf('filed').count, places.changes]).toEqual([4, 0]);
  });

  it('leaves rows out of a count on request, held or not', () => {
    const trouble = new Set(['PAN-2']);
    remember({ working: ['PAN-1', 'PAN-2'] });
    const known = { working: ['PAN-2', 'PAN-1'] };
    const view = render(<Page known={known} />);
    expect([places.stateOf('working').count, places.stateOf('working', trouble).count]).toEqual([2, 1]);
    view.rerender(<Page known={known} reading={false} />);
    step();
    expect(places.held).toBe(false);
    expect([places.stateOf('working').count, places.stateOf('working', trouble).count]).toEqual([2, 1]);
  });

  it('gives a line of "Needs you" a place, but never counts it', () => {
    const view = render(<Page known={{ needs: [':empty'], merge: ['PAN-1'] }} />);
    view.rerender(<Page known={{ needs: [':gap', ':accept', 'question:1'], merge: ['PAN-1'] }} />);
    expect(drawn('needs')).toEqual(['(:empty)']);
    expect(places.placed('needs', [<Row key=":gap" id=":gap" />]).lacks(':gap')).toBe(true);
    expect(places.stateOf('needs')).toEqual({ count: 0, complete: false, hasRows: false });
    expect(places.changes).toBe(1);
  });

  it('counts an issue that is in no group any more, but not one that a row of "Needs you" stands for', () => {
    remember({ working: ['PAN-1', 'PAN-2', 'PAN-3'] });
    const page = (reading: boolean) => <Page known={{ needs: ['decision:2'] }} issues={[d('PAN-1'), d('PAN-2')]} covered={['PAN-2']} reading={reading} />;
    render(page(true)).rerender(page(false));
    // PAN-1 left all groups, and the decision about PAN-2 waits for a place. PAN-3 is blank: nothing is known of it.
    expect(places.changes).toBe(2);
    expect(places.stateOf('working').count).toBe(2);
  });

  it('remembers the rows above "Show more" with their heights, also when the person has opened the rest', () => {
    render(<Page known={{ merge: ['PAN-1', 'PAN-2', 'PAN-3'], paused: ['agent-1'] }} reading={false} limit={2} />);
    const first = [{ group: 'merge', rows: [{ key: 'PAN-1', height: 41 }, { key: 'PAN-2', height: 41 }], more: true }, { group: 'paused', rows: [{ key: 'agent-1', height: 41 }] }];
    expect(readPlaces('home:*', window.innerWidth)).toEqual(first);
    act(() => screen.getByRole('button', { name: 'Show 1 more' }).click());
    expect(drawn('merge')).toHaveLength(3);
    expect(readPlaces('home:*', window.innerWidth)).toEqual(first);
  });

  it('remembers nothing while the page still reads', () => {
    render(<Page known={{ merge: ['PAN-1'] }} />);
    act(() => places.release());
    expect(places.held).toBe(false);
    expect(readPlaces('home:*')).toBeNull();
  });
});

describe('homeGroups', () => {
  const ROWS: HomeRows = { needsItems: [], cards: [], ready: [], readyToStart: [], filed: [], working: [d('PAN-1')], trouble: [{ derivation: d('PAN-2'), kind: 'stuck' }], paused: [], finished: [], outside: 0, empty: false };
  const card = (key: string, decision?: object) => ({ item: { key, decision } }) as unknown as HomeRows['cards'][number];
  const keysOf = (groups: HomeGroup[], name: HomeGroupName) => groups.find(({ group }) => group === name)!.keys;

  it('has the lines of "Needs you" around its rows, and the trouble before the work', () => {
    const empty = homeGroups(ROWS, ['project:a'], { gap: true, chosen: true });
    expect(empty.map(({ group }) => group)).toEqual(NAMES);
    expect(keysOf(empty, 'needs')).toEqual([':gap', ':empty', ':outside']);
    expect(empty.find(({ group }) => group === 'working')).toMatchObject({ keys: ['PAN-2', 'PAN-1'], limit: 6 });
    const asked = homeGroups({ ...ROWS, cards: [card('a'), card('b', { agentQuestion: {} })] }, [], { gap: false, chosen: false });
    expect(keysOf(asked, 'needs')).toEqual([':accept', 'a', 'b']);
    const ofIssue = ['issue:PAN-4', 'decision:4'].map((key) => ({ item: { key, issueId: 'PAN-4' } }) as unknown as HomeRows['cards'][number]);
    expect(keysOf(homeGroups({ ...ROWS, cards: ofIssue }, [], { gap: false, chosen: false }), 'needs')).toEqual(['PAN-4', 'decision:4']);
  });

  it('adds the counts that are known', () => {
    expect([sumOf([2, '–', 1]), sumOf(['–', '–']), sumOf([])]).toEqual([3, '–', 0]);
  });
});
