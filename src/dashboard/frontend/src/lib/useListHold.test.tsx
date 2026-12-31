import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ListChanges } from '../components/shared/ListChanges';
import { writePlaces } from './listPlaces';
import { useKeptPlaces, useListHold } from './useListHold';

function List({ name = 'a', reading, building = [], review = [] }: { name?: string; reading: boolean; building?: string[]; review?: string[] }) {
  const hold = useListHold(name, reading);
  const places = useKeptPlaces(name, hold.held, [{ group: 'building', keys: building }, { group: 'review', keys: review }], false);
  return (
    <div data-testid="list" {...hold.listProps}>
      <ListChanges count={places?.changes ?? 0} onShow={hold.release} />
      <button type="button">row</button>
      <output data-testid="held">{String(hold.held)}</output>
      <output data-testid="places">{places ? places.groups.map(({ group, rows }) => `${group}:${rows.map(({ key }) => key).join(',')}`).join(' ') : 'true groups'}</output>
    </div>
  );
}

const held = () => screen.getByTestId('held').textContent === 'true';
const places = () => screen.getByTestId('places').textContent;
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const mouse = { pointerType: 'mouse' };
const visibility = vi.spyOn(document, 'visibilityState', 'get');

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  visibility.mockReturnValue('visible');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useListHold', () => {
  it('holds while the page reads, and not after it', () => {
    const { rerender } = render(<List reading />);
    pass(9_000);
    expect(held()).toBe(true);
    rerender(<List reading={false} />);
    pass(0);
    expect(held()).toBe(false);
    rerender(<List reading />);
    pass(0);
    expect(held()).toBe(false);
  });

  it('holds nothing when everything is known from the start', () => {
    render(<List reading={false} />);
    expect(held()).toBe(false);
  });

  it('waits at most 10 s for a silent source', () => {
    const { rerender } = render(<List reading />);
    pass(9_999);
    expect(held()).toBe(true);
    pass(1);
    expect(held()).toBe(false);
    rerender(<List reading={false} />);
    pass(0);
    expect(held()).toBe(false);
  });

  it('holds while a mouse is over the list, and ends when it leaves', () => {
    const { rerender } = render(<List reading />);
    fireEvent.pointerMove(screen.getByTestId('list'), mouse);
    rerender(<List reading={false} />);
    pass(30_000);
    expect(held()).toBe(true);
    fireEvent.pointerLeave(screen.getByTestId('list'), mouse);
    expect(held()).toBe(false);
  });

  it('does not wait for a mouse that rests for 60 s', () => {
    const { rerender } = render(<List reading />);
    fireEvent.pointerMove(screen.getByTestId('list'), mouse);
    rerender(<List reading={false} />);
    pass(40_000);
    fireEvent.pointerMove(screen.getByTestId('list'), mouse);
    pass(59_000);
    expect(held()).toBe(true);
    pass(2_000);
    expect(held()).toBe(false);
  });

  it('ends when the tab is hidden', () => {
    const { rerender } = render(<List reading />);
    fireEvent.pointerMove(screen.getByTestId('list'), mouse);
    rerender(<List reading={false} />);
    pass(1_000);
    visibility.mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    expect(held()).toBe(false);
  });

  it('does not count a finger', () => {
    const { rerender } = render(<List reading />);
    fireEvent.pointerMove(screen.getByTestId('list'), { pointerType: 'touch' });
    rerender(<List reading={false} />);
    pass(0);
    expect(held()).toBe(false);
  });

  it('holds while the keyboard focus is in the list', () => {
    const { rerender } = render(<List reading />);
    act(() => screen.getByRole('button', { name: 'row' }).focus());
    rerender(<List reading={false} />);
    pass(30_000);
    expect(held()).toBe(true);
    act(() => screen.getByRole('button', { name: 'row' }).blur());
    pass(1_000);
    expect(held()).toBe(false);
  });

  it('starts again for another list', () => {
    const { rerender } = render(<List reading />);
    pass(10_000);
    rerender(<List name="b" reading />);
    expect(held()).toBe(true);
    pass(9_000);
    expect(held()).toBe(true);
    pass(1_000);
    expect(held()).toBe(false);
    rerender(<List name="c" reading={false} />);
    expect(held()).toBe(false);
  });
});

describe('the kept places', () => {
  it('are the first ones shown on a first visit; a press shows the true groups at once', () => {
    const { rerender } = render(<List reading />);
    expect(places()).toBe('');
    rerender(<List reading review={['A', 'B']} />);
    rerender(<List reading building={['A']} review={['B', 'C']} />);
    expect(places()).toBe('review:A,B,C');
    fireEvent.click(screen.getByRole('button', { name: '1 change · Show' }));
    expect(places()).toBe('true groups');
    expect(screen.queryByTestId('list-changes')).toBeNull();
  });

  it('are those of the memory of this list', () => {
    writePlaces('a', [{ group: 'building', rows: [{ key: 'A' }, { key: 'GONE' }] }]);
    writePlaces('b', [{ group: 'review', rows: [{ key: 'X' }] }]);
    const { rerender } = render(<List reading review={['A']} />);
    expect(places()).toBe('building:A,GONE');
    rerender(<List name="b" reading building={['X', 'Y']} />);
    expect(places()).toBe('review:X');
    expect(screen.getByTestId('list-changes').textContent).toBe('2 changes · Show');
  });
});
