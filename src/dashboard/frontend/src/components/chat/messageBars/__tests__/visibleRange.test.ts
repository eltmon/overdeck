import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineKey } from '@overdeck/contracts';
import type { MessagesTimelineRow } from '../../MessagesTimeline.logic';
import type { VisibleRange } from '../marks';
import { createVisibleRange, measureVisibleRange } from '../visibleRange';

const at = (i: number) => new Date(Date.UTC(2026, 11, 24) + i * 1000).toISOString();
const key = (i: number): TimelineKey => [at(i), i, 0, `m${i}`];
const range = (first: number, last: number): VisibleRange => ({ first: key(first), last: key(last) });

describe('createVisibleRange', () => {
  let frames: FrameRequestCallback[];
  const runFrame = () => { for (const frame of frames.splice(0)) frame(0); };

  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.splice(id - 1, 1); });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('tells about a new range once', () => {
    const store = createVisibleRange();
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    store.set(range(1, 5));
    store.set(range(1, 5));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get()).toEqual(range(1, 5));
    store.set(range(2, 5));
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    store.set(null);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('measures once for several scroll events in one frame', () => {
    const store = createVisibleRange();
    const measure = vi.fn(() => range(1, 5));
    store.measureWith(measure);
    for (let i = 0; i < 5; i++) store.refresh();
    expect(measure).not.toHaveBeenCalled();
    runFrame();
    expect(measure).toHaveBeenCalledTimes(1);
    store.refresh();
    runFrame();
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('uses the newest way to measure in a frame that was already asked for', () => {
    const store = createVisibleRange();
    store.measureWith(() => range(1, 2));
    store.measureWith(() => range(3, 4));
    runFrame();
    expect(store.get()).toEqual(range(3, 4));
  });

  it('measures nothing after it was stopped', () => {
    const store = createVisibleRange();
    const measure = vi.fn(() => range(1, 2));
    store.measureWith(measure);
    store.stop();
    runFrame();
    store.refresh();
    runFrame();
    expect(measure).not.toHaveBeenCalled();
  });
});

describe('measureVisibleRange', () => {
  const message = (i: number): MessagesTimelineRow => ({
    kind: 'message', id: `m${i}`, createdAt: at(i), message: { id: `m${i}`, role: 'user', text: '', createdAt: at(i), sequence: i },
  } as MessagesTimelineRow);
  const working = { kind: 'working', id: 'working', createdAt: null } as unknown as MessagesTimelineRow;
  const rows = [...Array.from({ length: 10 }, (_, i) => message(i)), working];

  /** A 100 px high screen whose tail rows start at row 6, with their tops given. */
  function container(tops: number[], height = 40): HTMLElement {
    const root = document.createElement('div');
    const rect = (top: number, bottom: number) => () => ({ top, bottom }) as DOMRect;
    root.getBoundingClientRect = rect(0, 100);
    const virtual = root.appendChild(document.createElement('div'));
    virtual.dataset.searchRowId = 'm3';
    virtual.dataset.index = '3';
    tops.forEach((top, i) => {
      const row = root.appendChild(document.createElement('div'));
      row.dataset.searchRowId = `m${6 + i}`;
      row.getBoundingClientRect = rect(top, top + height);
    });
    return root;
  }

  it.each<[string, number[], { startIndex: number; endIndex: number }, VisibleRange]>([
    ['virtual rows only', [200, 240], { startIndex: 2, endIndex: 4 }, range(2, 4)],
    ['virtual and tail rows', [30, 70, 110], { startIndex: 5, endIndex: 5 }, range(5, 7)],
    ['tail rows only', [-60, -20, 20, 60], { startIndex: 5, endIndex: 5 }, range(7, 9)],
  ])('%s', (_name, tops, virtual, expected) => {
    expect(measureVisibleRange(container(tops), rows, 6, virtual)).toEqual(expected);
  });

  it('takes the row before a row without a time', () => {
    expect(measureVisibleRange(container([-140, -100, -60, 0, 50]), rows, 6, null)).toEqual(range(9, 9));
  });

  it('has no range without a container or a row on screen', () => {
    expect(measureVisibleRange(null, rows, 6, null)).toBeNull();
    expect(measureVisibleRange(container([]), rows, 6, null)).toBeNull();
  });
});
