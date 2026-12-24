import { act, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
});
