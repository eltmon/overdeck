/**
 * PAN-7061: buttons that scroll the Board to a column. They show only while the
 * columns do not fit: 5 x 220 px + 4 x 16 px = 1164 px, and for the seven steps of the
 * Flywheel 7 x 220 px + 6 x 16 px = 1636 px (PAN-8035). The container is this
 * row's own wrapper, which is as wide as the board.
 * The wrapper drops the parent's space-y-4 gap and the nav pads itself, so the hidden
 * row takes no height on a wide page.
 */
import type { RefObject } from 'react';

export interface BoardColumnNavItem { key: string; title: string; count: number }

const columnTestId = (key: string) => `droppable-column-${key}`;

export function BoardColumnNav({ columns, boardRef, testIdOf = columnTestId }: {
  columns: BoardColumnNavItem[];
  boardRef: RefObject<HTMLDivElement | null>;
  /** The test id of the element that a button scrolls to. */
  testIdOf?: (key: string) => string;
}) {
  const showColumn = (key: string) => {
    const board = boardRef.current;
    const column = board?.querySelector(`[data-testid="${testIdOf(key)}"]`);
    if (!board || !column) return;
    // Only the board moves: scrollIntoView could also scroll the page.
    board.scrollBy({ left: column.getBoundingClientRect().left - board.getBoundingClientRect().left, behavior: 'smooth' });
  };
  return (
    <div className="@container !mt-0">
      <nav aria-label="Board columns" data-testid="board-column-nav" className={`flex flex-wrap gap-1 pt-4 ${columns.length === 7 ? '@[1636px]:hidden' : '@[1164px]:hidden'}`}>
        {columns.map((column) => (
          <button
            key={column.key}
            type="button"
            onClick={() => showColumn(column.key)}
            className="rounded-[var(--radius-sm)] border border-border bg-card px-[9px] py-[5px] text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            {column.title} <span className="tabular-nums">{column.count}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
