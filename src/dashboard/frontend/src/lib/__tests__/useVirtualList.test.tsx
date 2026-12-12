import { act, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, it } from 'vitest';
import { useVirtualList } from '../useVirtualList';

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
});
