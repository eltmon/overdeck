import { act, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VirtualListHandle } from '../useVirtualList';
import { findScrollParent, useVirtualList } from '../useVirtualList';

function Harness({ count }: { count: number }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const list = useVirtualList({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 50,
  });
  return (
    <div ref={scrollRef} data-testid="scroller" style={{ height: 800, overflowY: 'auto' }}>
      <div data-testid="inner" style={{ position: 'relative', height: list.totalSize }}>
        {list.virtualItems.map((item) => (
          <div
            key={item.key}
            ref={list.measureElement}
            data-index={item.index}
            data-testid="row"
            style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}
          >
            Row {item.index}
          </div>
        ))}
      </div>
    </div>
  );
}

function renderedIndexes(container: HTMLElement): number[] {
  return Array.from(container.querySelectorAll('[data-testid="row"]')).map((row) => Number(row.getAttribute('data-index')));
}

describe('useVirtualList (PAN-6446)', () => {
  it('mounts a window of rows and reports the full size', () => {
    const { container, getByTestId } = render(<Harness count={200} />);
    const rows = renderedIndexes(container);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(40);
    expect(getByTestId('inner').style.height).toBe('10000px');
  });

  it('moves the window when the scroll element scrolls', () => {
    const { container, getByTestId } = render(<Harness count={200} />);
    const scroller = getByTestId('scroller');
    act(() => {
      scroller.scrollTop = 5000;
      fireEvent.scroll(scroller);
    });
    const rows = renderedIndexes(container);
    expect(rows.some((index) => index >= 90 && index <= 110)).toBe(true);
    expect(rows).not.toContain(0);
    expect(rows.length).toBeLessThan(40);
  });

  it('keeps the window bounded after every mounted row is measured', () => {
    const { container, rerender } = render(<Harness count={200} />);
    // Rows were measured through their ref on mount; re-render twice so any
    // measurement-driven growth would show up.
    rerender(<Harness count={200} />);
    rerender(<Harness count={200} />);
    expect(renderedIndexes(container).length).toBeLessThan(40);
  });

  it('renders exactly the remaining rows when count shrinks', () => {
    const { container, rerender } = render(<Harness count={200} />);
    rerender(<Harness count={5} />);
    expect(renderedIndexes(container)).toEqual([0, 1, 2, 3, 4]);
  });

  describe('a list inside a scrolling ancestor (getListElement)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    let handle: VirtualListHandle | null = null;

    function NestedHarness() {
      const listRef = useRef<HTMLDivElement>(null);
      const list = useVirtualList({
        count: 200,
        getScrollElement: () => findScrollParent(listRef.current),
        getListElement: () => listRef.current,
        estimateSize: () => 50,
      });
      handle = list;
      return (
        <div data-testid="ancestor" style={{ overflowY: 'auto', height: 800 }}>
          <div style={{ height: 200 }}>content above the list</div>
          <div ref={listRef} data-testid="list">
            <div style={{ position: 'relative', height: list.totalSize }}>
              {list.virtualItems.map((item) => (
                <div key={item.key} ref={list.measureElement} data-index={item.index} data-testid="row">Row {item.index}</div>
              ))}
            </div>
          </div>
        </div>
      );
    }

    it('leaves the content above the list in view when it attaches', () => {
      const scrollTo = vi.spyOn(HTMLElement.prototype, 'scrollTo');
      render(<NestedHarness />);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('reads offsets from the list top and writes them back in the ancestor\'s coordinates', () => {
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200 + 200 * 50);
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
      const { getByTestId } = render(<NestedHarness />);
      const ancestor = getByTestId('ancestor');
      const listEl = getByTestId('list');
      // Layout: the ancestor sits at the viewport top; the list starts 200 px
      // into its content.
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const top = this === listEl ? 200 - ancestor.scrollTop : 0;
        return { top, bottom: top + 800, left: 0, right: 300, width: 300, height: 800, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      });

      act(() => {
        handle!.scrollToIndex(20, { align: 'start' });
      });
      expect(ancestor.scrollTop).toBe(200 + 20 * 50);

      act(() => {
        fireEvent.scroll(ancestor);
      });
      const rows = Array.from(document.querySelectorAll('[data-testid="row"]')).map((row) => Number(row.getAttribute('data-index')));
      expect(rows).toContain(20);
      expect(rows).not.toContain(0);
    });
  });

  describe('the end of the list (PAN-7537)', () => {
    const BOX = 800;
    const ABOVE = 200;
    type Heights = (index: number) => number;
    let observers: { report: ResizeObserverCallback; targets: Set<Element> }[] = [];

    beforeEach(() => {
      vi.useFakeTimers();
      observers = [];
      vi.stubGlobal('ResizeObserver', class {
        private targets = new Set<Element>();
        constructor(report: ResizeObserverCallback) { observers.push({ report, targets: this.targets }); }
        observe(el: Element) { this.targets.add(el); }
        unobserve(el: Element) { this.targets.delete(el); }
        disconnect() { this.targets.clear(); }
      });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    function EndHarness({ count, nested }: { count: number; nested: boolean }) {
      const scrollRef = useRef<HTMLDivElement>(null);
      const listRef = useRef<HTMLDivElement>(null);
      const list = useVirtualList({
        count,
        getScrollElement: () => scrollRef.current,
        estimateSize: () => 50,
        ...(nested ? { getListElement: () => listRef.current } : {}),
      });
      return (
        <div ref={scrollRef} data-testid="scroller">
          <div ref={listRef} data-testid="inner" style={{ height: list.totalSize }}>
            {list.virtualItems.map((item) => (
              <div key={item.key} ref={list.measureElement} data-index={item.index} data-testid="row" data-start={item.start} />
            ))}
          </div>
        </div>
      );
    }

    /** A list of 50 px estimates with the layout happy-dom lacks: a box of 800 px, and a scrollTop that stops at both ends. */
    function renderList({ count = 100, nested = false, heights }: { count?: number; nested?: boolean; heights: Heights }) {
      const view = render(<EndHarness count={count} nested={nested} />);
      const scroller = view.getByTestId('scroller');
      const inner = view.getByTestId('inner');
      const above = nested ? ABOVE : 0;
      let real = heights;
      let top = 0;
      const rows = () => Array.from(inner.children) as HTMLElement[];
      // A drawn row that is taller than its place sticks out of the list until the list has grown.
      const scrollHeight = () => Math.max(
        BOX,
        above + parseFloat(inner.style.height),
        ...rows().map((row) => above + Number(row.dataset.start) + real(Number(row.dataset.index))),
      );
      const end = () => scrollHeight() - BOX;
      const setTop = (value: number) => { top = Math.min(Math.max(0, value), end()); };
      Object.defineProperties(scroller, {
        clientHeight: { get: () => BOX },
        scrollHeight: { get: scrollHeight },
        scrollTop: { get: () => top, set: setTop },
        scrollTo: { value: (to: ScrollToOptions) => setTop(to.top ?? 0) },
      });
      vi.spyOn(inner, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, above - top, 300, parseFloat(inner.style.height)));

      const report = () => {
        for (const { report: callback, targets } of observers) {
          const entries = [...targets].filter((el) => el.isConnected && el.hasAttribute('data-index')).map((target) => ({
            target,
            borderBoxSize: [{ blockSize: real(Number(target.getAttribute('data-index'))), inlineSize: 300 }],
          }));
          if (entries.length > 0) callback(entries as unknown as ResizeObserverEntry[], {} as ResizeObserver);
        }
      };
      const scrollTo = (value: number) => act(() => { setTop(value); fireEvent.scroll(scroller); });
      const measure = () => act(report);
      const rest = () => act(() => { vi.advanceTimersByTime(200); });
      return {
        ...view,
        scroller,
        end,
        report,
        scrollTo,
        measure,
        rest,
        top: () => top,
        grow: (next: Heights) => { real = next; },
        /** What a browser does until nothing changes: measure the drawn rows, tell of a moved list, come to rest. */
        settle: () => {
          for (let round = 0; round < 12; round++) {
            const before = top;
            measure();
            if (top !== before) scrollTo(top);
            rest();
          }
        },
      };
    }

    it('stays at the end when the rows drawn there are taller than their estimates', () => {
      const list = renderList({ heights: () => 54 });
      list.scrollTo(list.end());
      list.settle();
      expect(list.end()).toBeGreaterThan(4200);
      expect(list.top()).toBe(list.end());
      expect(renderedIndexes(list.container)).toContain(99);
    });

    it('reaches the end when a scroll comes to rest on the end the list had before', () => {
      const list = renderList({ heights: () => 54 });
      const asked = list.end();
      for (const place of [300, 1500]) {
        list.scrollTo(place);
        list.measure();
      }
      list.scrollTo(asked);
      expect(list.end()).toBeGreaterThan(asked + 1);
      list.rest();
      list.settle();
      expect(list.top()).toBe(list.end());
    });

    it('stays at the end when the last row sticks out before it is measured', () => {
      const list = renderList({ heights: (index) => (index === 99 ? 90 : 50) });
      list.scrollTo(list.end());
      expect(list.end()).toBe(4240);
      expect(list.top()).toBe(4200);
      list.measure();
      expect(list.top()).toBe(4240);
    });

    it('reaches the end that was current when the wheel turned again', () => {
      const list = renderList({ heights: () => 54 });
      for (const place of [300, 1500]) {
        list.scrollTo(place);
        list.measure();
      }
      const asked = list.end();
      act(() => { fireEvent.wheel(list.scroller); });
      list.scrollTo(2700);
      list.measure();
      list.scrollTo(asked);
      expect(list.end()).toBeGreaterThan(asked + 1);
      list.rest();
      expect(list.top()).toBe(list.end());
    });

    it('leaves a reader who stops on an end that the list had in between', () => {
      const list = renderList({ heights: () => 54 });
      const ends: number[] = [];
      for (const place of [300, 1200, 2100, 3000]) {
        ends.push(list.end());
        list.scrollTo(place);
        list.measure();
      }
      list.scrollTo(ends[1]!);
      list.rest();
      expect(ends[1]! - ends[0]!).toBeGreaterThan(1);
      expect(list.end() - ends[1]!).toBeGreaterThan(1);
      expect(list.top()).toBe(ends[1]);
    });

    it('goes to the end of a list that starts below other content', () => {
      const list = renderList({ nested: true, heights: () => 54 });
      list.scrollTo(list.end());
      list.settle();
      expect(list.end()).toBeGreaterThan(ABOVE + 4200);
      expect(list.top()).toBe(list.end());
    });

    it('leaves a reader who turned back up before the rows were laid out', () => {
      const list = renderList({ heights: () => 54 });
      list.scrollTo(list.end());
      act(() => {
        list.report();
        list.scroller.scrollTop -= 40;
      });
      expect(list.top()).toBe(4160);
      list.scrollTo(4160);
      list.rest();
      expect(list.top()).toBe(4160);
    });

    it.each([
      ['taller than its estimate', 54],
      ['as high as its estimate', 50],
    ])('does not follow a row that grows after its first measurement, first %s', (_name, first) => {
      const list = renderList({ heights: () => first });
      list.scrollTo(list.end());
      list.settle();
      const place = list.end();
      expect(list.top()).toBe(place);
      list.grow((index) => (index === 99 ? first + 200 : first));
      list.settle();
      expect(list.end()).toBe(place + 200);
      expect(list.top()).toBe(place);
    });

    it('does not scroll down a list that is still at its top', () => {
      const list = renderList({ count: 10, heights: () => 100 });
      list.scrollTo(0);
      list.settle();
      expect(list.end()).toBe(200);
      expect(list.top()).toBe(0);
    });

    it('does not follow rows that are added at the end', () => {
      const list = renderList({ heights: () => 54 });
      list.scrollTo(list.end());
      list.settle();
      const place = list.top();
      list.rerender(<EndHarness count={105} nested={false} />);
      list.settle();
      expect(list.end()).toBe(place + 5 * 54);
      expect(list.top()).toBe(place);
    });
  });
});
