import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState } from '../../types';
import { readPlaces, writePlaces } from '../../lib/listPlaces';
import type { BucketedFeature, PipelineBucketPhase } from './pipeline-helpers';
import { useHeldLanes, type HeldLanesInput } from './useHeldLanes';

const entry = (issueId: string, state: DerivedIssueState['state'], phase: PipelineBucketPhase): BucketedFeature => ({
  feature: { issueId, title: `Title ${issueId}`, projectName: 'demo', branch: '', status: 'idle', stateLabel: '', agentStatus: 'running', hasPlanning: false, hasPrd: false, hasState: false, isShadow: false },
  derived: { issueId, state } as DerivedIssueState,
  phase,
});
const building = (id: string) => entry(id, 'working', 'work');
const review = (id: string) => entry(id, 'in-review', 'review');
const merged = (id: string) => entry(id, 'merged', 'ship');

const INPUT: HeldLanesInput = { name: 'backlog:demo', entries: [], options: {}, reading: true, closed: true, titleOf: () => undefined };
const mount = (input: Partial<HeldLanesInput>) => renderHook((props: Partial<HeldLanesInput>) => useHeldLanes({ ...INPUT, ...props }), { initialProps: input });
const remember = (lanes: Record<string, string[]>) => writePlaces('backlog:demo', Object.entries(lanes).map(([group, keys]) => ({ group, rows: keys.map((key) => ({ key })) })));
const shown = ({ groups }: ReturnType<typeof useHeldLanes>) => groups.map(({ key, count, rows }) => `${key} ${count}: ${rows.map(({ id, entry: known, title }) => (known || title ? id : `(${id})`)).join(' ')}`);
const step = () => act(() => { vi.advanceTimersByTime(0); });

beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('useHeldLanes', () => {
  it('keeps each issue in its last lane, with its own entry, and counts it once', () => {
    remember({ building: ['A-1', 'A-2'], review: ['A-3'] });
    const { result, rerender } = mount({ entries: [review('A-1'), building('A-2')] });
    expect(shown(result.current)).toEqual(['building 2: A-1 A-2', 'review –: (A-3)']);
    expect(result.current.groups[0]!.entries[0]!.derived?.state).toBe('in-review');
    expect([...result.current.ids]).toEqual(['A-1', 'A-2', 'A-3']);

    rerender({ entries: [review('A-1'), building('A-2'), review('A-3')], reading: false });
    expect(shown(result.current)).toEqual(['building 2: A-1 A-2', 'review 1: A-3']);
    expect(result.current.changes([])).toBe(1);
    step();
    expect(result.current.held).toBe(false);
    expect(shown(result.current)).toEqual(['building 1: A-2', 'review 2: A-1 A-3', 'ready 0: ', 'stalled 0: ', 'parents 0: ']);
    expect(result.current.changes([])).toBe(0);
  });

  it('counts a title alone as a row, because it is drawn', () => {
    remember({ building: ['A-1', 'A-2'] });
    const { result } = mount({ titleOf: (id) => (id === 'A-2' ? 'Title' : undefined) });
    expect(shown(result.current)).toEqual(['building 1: (A-1) A-2']);
  });

  it('while it reads, counts only an issue that is drawn nowhere', () => {
    remember({ review: ['A-1'] });
    const { result, rerender } = mount({ entries: [building('A-1'), building('A-7'), building('A-8')] });
    expect(result.current.changes([{ issueId: 'A-7' }])).toBe(1);
    expect([...result.current.unplaced]).toEqual(['A-7', 'A-8']);
    rerender({ entries: [building('A-1'), building('A-7'), building('A-8')], reading: false });
    expect(result.current.changes([{ issueId: 'A-7' }])).toBe(3);
  });

  it('counts an issue that has left the lanes when all is read', () => {
    remember({ building: ['A-1'] });
    const { result } = mount({ entries: [merged('A-1')] });
    expect(result.current.changes([])).toBe(0);
    const other = mount({ name: 'backlog:demo', entries: [merged('A-1')] });
    other.rerender({ entries: [merged('A-1')], reading: false });
    expect(other.result.current.changes([])).toBe(1);
  });

  it('on a first visit lets lanes in until the backlog stands below them', () => {
    const { result, rerender } = mount({ closed: false });
    rerender({ closed: false, entries: [building('A-1')] });
    rerender({ closed: true, entries: [building('A-1'), review('A-2')] });
    expect(shown(result.current)).toEqual(['building 1: A-1', 'review 1: A-2']);
    rerender({ closed: true, entries: [building('A-1'), review('A-2'), review('A-3')] });
    expect(shown(result.current)).toEqual(['building 1: A-1', 'review 1: A-2']);
    expect(result.current.changes([])).toBe(1);
  });

  it('on a first visit without a lane shows none above a backlog that is drawn', () => {
    const { result, rerender } = mount({ above: { keys: ['facts'], first: ['facts'] } });
    rerender({ above: { keys: ['facts'], first: ['facts'] }, entries: [building('A-1')] });
    expect(shown(result.current)).toEqual([]);
    expect([...result.current.above.keys()]).toEqual(['facts']);
    act(() => result.current.release());
    expect(shown(result.current)[0]).toBe('building 1: A-1');
  });

  it('gives the facts no room when the last visit had none', () => {
    remember({ building: ['A-1'] });
    expect([...mount({ above: { keys: [], first: ['facts'] } }).result.current.above.keys()]).toEqual([]);
  });

  it('remembers the true lanes only after everything is read', () => {
    const { result, rerender } = mount({ entries: [building('A-1')] });
    act(() => result.current.release());
    expect(readPlaces('backlog:demo')).toBeNull();
    rerender({ entries: [building('A-1'), review('A-2')], reading: false, above: { keys: ['facts'] } });
    expect(readPlaces('backlog:demo')!.map(({ group, rows }) => [group, rows.map(({ key }) => key)])).toEqual([['above', ['facts']], ['building', ['A-1']], ['review', ['A-2']]]);
  });

  it('holds what stands between the lanes and the backlog: a late line waits, a remembered one keeps its place', () => {
    const { result, rerender } = mount({ entries: [building('A-1')] });
    rerender({ entries: [building('A-1')], below: ['train'] });
    expect([...result.current.below]).toEqual([]);
    expect(result.current.changes([])).toBe(1);
    rerender({ entries: [building('A-1')], below: ['train'], reading: false });
    step();
    expect([...result.current.below.keys()]).toEqual(['train']);
    expect(result.current.changes([])).toBe(0);
    expect([...mount({ entries: [building('A-1')] }).result.current.below.keys()]).toEqual(['train']);
  });

  it('remembers the height of what stands above the table, for a window of the same width', () => {
    const above = (width: number) => ({ keys: ['news', 'needs:2'], width });
    const { result, rerender } = mount({ above: above(1440), entries: [building('A-1')] });
    const list = document.createElement('div');
    list.innerHTML = '<div data-place="needs:2"></div>';
    vi.spyOn(list.firstElementChild!, 'getBoundingClientRect').mockReturnValue({ height: 90 } as DOMRect);
    result.current.listProps.ref.current = list;
    act(() => result.current.release());
    rerender({ above: above(1440), entries: [building('A-1')], reading: false });
    const next = (width: number) => [...mount({ above: { keys: [], width } }).result.current.above];
    expect(next(1440)).toEqual([['news', undefined], ['needs:2', 90]]);
    expect(next(390)).toEqual([]);
  });
});
