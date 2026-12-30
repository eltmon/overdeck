/**
 * PAN-7061 (WI-3) — the column buttons that scroll the Board when its five
 * columns do not fit side by side.
 */
import { createRef } from 'react';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BoardColumnNav } from '../BoardColumnNav';

const COLUMNS = [
  { key: 'not-started', title: 'Not started', count: 3 },
  { key: 'planned', title: 'Planned', count: 1 },
  { key: 'building', title: 'Building', count: 2 },
  { key: 'review', title: 'Review and merge', count: 0 },
  { key: 'done', title: 'Done', count: 5 },
];

function renderWithBoard() {
  const boardRef = createRef<HTMLDivElement>();
  const { container } = render(
    <div>
      <div ref={boardRef} data-testid="board-columns">
        {COLUMNS.map((column) => (
          <div key={column.key} data-testid={`droppable-column-${column.key}`}>
            {column.title}
          </div>
        ))}
      </div>
      <BoardColumnNav boardRef={boardRef} columns={COLUMNS} />
    </div>,
  );
  return { boardRef, container };
}

describe('BoardColumnNav', () => {
  it('shows one button per column with its title and count', () => {
    renderWithBoard();
    const nav = screen.getByTestId('board-column-nav');
    const buttons = within(nav).getAllByRole('button');
    expect(buttons).toHaveLength(5);
    expect(buttons[0]).toHaveTextContent('Not started');
    expect(buttons[0]).toHaveTextContent('3');
    expect(buttons[4]).toHaveTextContent('Done');
    expect(buttons[4]).toHaveTextContent('5');
  });

  it('scrolls the board by the difference between the column and board left edges on click', () => {
    const { boardRef } = renderWithBoard();
    const board = boardRef.current!;
    const column = screen.getByTestId('droppable-column-review');
    vi.spyOn(board, 'getBoundingClientRect').mockReturnValue({ left: 100, top: 0, width: 500, height: 100, right: 600, bottom: 100, x: 100, y: 0, toJSON: () => ({}) });
    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue({ left: 340, top: 0, width: 220, height: 100, right: 560, bottom: 100, x: 340, y: 0, toJSON: () => ({}) });
    const scrollBy = vi.fn();
    board.scrollBy = scrollBy;

    screen.getByRole('button', { name: /Review/ }).click();

    expect(scrollBy).toHaveBeenCalledWith({ left: 240, behavior: 'smooth' });
  });

  it('does nothing when the clicked column has no matching board element', () => {
    const boardRef = createRef<HTMLDivElement>();
    render(
      <div>
        <div ref={boardRef} data-testid="board-columns" />
        <BoardColumnNav boardRef={boardRef} columns={[{ key: 'missing', title: 'Missing', count: 0 }]} />
      </div>,
    );
    const board = boardRef.current!;
    const scrollBy = vi.fn();
    board.scrollBy = scrollBy;

    screen.getByRole('button', { name: /Missing/ }).click();

    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('hides below a board width of 1164px via container query, not JS', () => {
    renderWithBoard();
    const nav = screen.getByTestId('board-column-nav');
    expect(nav.className).toContain('@[1164px]:hidden');
  });

  it('PAN-8035: with the seven steps of the Flywheel hides from 1636px, and finds a step by its own test id', () => {
    const boardRef = createRef<HTMLDivElement>();
    const steps = ['plan', 'build', 'checks', 'review', 'merge', 'deploy', 'done'].map((key) => ({ key, title: key, count: 0 }));
    render(
      <div>
        <div ref={boardRef}><section data-testid="flywheel-lane-merge" /></div>
        <BoardColumnNav boardRef={boardRef} columns={steps} testIdOf={(key) => `flywheel-lane-${key}`} />
      </div>,
    );
    expect(screen.getByTestId('board-column-nav')).toHaveClass('@[1636px]:hidden');
    expect(screen.getByTestId('board-column-nav')).not.toHaveClass('@[1164px]:hidden');
    const scrollBy = vi.fn();
    boardRef.current!.scrollBy = scrollBy;
    screen.getByRole('button', { name: /merge/ }).click();
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });
});
