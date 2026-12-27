/**
 * PAN-6600: the split's clamp helper and the shared `ColumnDivider`
 * drag/keyboard primitive. Full restore/persist/hidden-state behavior through
 * `LeftColumn` is covered in `LeftColumn.test.tsx`.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  ColumnDivider, clampSplit, SPLIT_MAX, SPLIT_MIN, type ColumnDividerHandlers,
} from '../columnDividers';

describe('clampSplit', () => {
  it('treats non-finite or non-positive values as no saved split', () => {
    expect(clampSplit(NaN)).toBeNull();
    expect(clampSplit(0)).toBeNull();
    expect(clampSplit(-10)).toBeNull();
  });

  it('clamps to the 15–85 range', () => {
    expect(clampSplit(5)).toBe(SPLIT_MIN);
    expect(clampSplit(99)).toBe(SPLIT_MAX);
  });

  it('rounds and passes through an in-range value', () => {
    expect(clampSplit(40)).toBe(40);
    expect(clampSplit(40.4)).toBe(40);
  });
});

function makeHandlers(overrides: Partial<ColumnDividerHandlers> = {}): ColumnDividerHandlers {
  return {
    onDragStart: vi.fn(() => 275),
    onDragPreview: vi.fn(),
    onDragEnd: vi.fn(),
    onReset: vi.fn(),
    onStep: vi.fn(),
    ...overrides,
  };
}

describe('ColumnDivider', () => {
  it('is a role=separator with the expected a11y wiring', () => {
    render(<ColumnDivider label="Resize conversation list" testId="divider" {...makeHandlers()} />);
    const divider = screen.getByTestId('divider');
    expect(divider).toHaveAttribute('role', 'separator');
    expect(divider).toHaveAttribute('aria-orientation', 'horizontal');
    expect(divider).toHaveAttribute('aria-label', 'Resize conversation list');
    expect(divider).toHaveAttribute('tabIndex', '0');
  });

  it('on pointerdown reads the start value, then previews by the pointer delta on move', () => {
    const handlers = makeHandlers();
    render(<ColumnDivider label="Resize conversation list" testId="divider" {...handlers} />);
    const divider = screen.getByTestId('divider');

    fireEvent.pointerDown(divider, { button: 0, clientY: 100, pointerId: 1 });
    expect(handlers.onDragStart).toHaveBeenCalledTimes(1);

    fireEvent.pointerMove(divider, { clientY: 0, pointerId: 1 });
    expect(handlers.onDragPreview).toHaveBeenCalledWith(275, -100);

    fireEvent.pointerUp(divider, { clientY: 0, pointerId: 1 });
    expect(handlers.onDragEnd).toHaveBeenCalledWith(true);
  });

  it('reports no movement to onDragEnd when the pointer never left its start position', () => {
    const handlers = makeHandlers();
    render(<ColumnDivider label="Resize conversation list" testId="divider" {...handlers} />);
    const divider = screen.getByTestId('divider');

    fireEvent.pointerDown(divider, { button: 0, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(divider, { clientY: 100, pointerId: 1 });
    expect(handlers.onDragEnd).toHaveBeenCalledWith(false);
  });

  it('ignores a non-primary pointer button', () => {
    const handlers = makeHandlers();
    render(<ColumnDivider label="Resize conversation list" testId="divider" {...handlers} />);
    fireEvent.pointerDown(screen.getByTestId('divider'), { button: 2, clientY: 100, pointerId: 1 });
    expect(handlers.onDragStart).not.toHaveBeenCalled();
  });

  it('a pointercancel ends the drag the same as pointerup', () => {
    const handlers = makeHandlers();
    render(<ColumnDivider label="Resize conversation list" testId="divider" {...handlers} />);
    const divider = screen.getByTestId('divider');
    fireEvent.pointerDown(divider, { button: 0, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(divider, { clientY: 50, pointerId: 1 });
    fireEvent.pointerCancel(divider, { clientY: 50, pointerId: 1 });
    expect(handlers.onDragEnd).toHaveBeenCalledWith(true);
  });

  it('double-click resets', () => {
    const handlers = makeHandlers();
    render(<ColumnDivider label="Resize conversation list" testId="divider" {...handlers} />);
    fireEvent.doubleClick(screen.getByTestId('divider'));
    expect(handlers.onReset).toHaveBeenCalledTimes(1);
  });

  it('ArrowUp steps -1 and ArrowDown steps +1', () => {
    const handlers = makeHandlers();
    render(<ColumnDivider label="Resize conversation list" testId="divider" {...handlers} />);
    const divider = screen.getByTestId('divider');
    fireEvent.keyDown(divider, { key: 'ArrowUp' });
    expect(handlers.onStep).toHaveBeenCalledWith(-1);
    fireEvent.keyDown(divider, { key: 'ArrowDown' });
    expect(handlers.onStep).toHaveBeenCalledWith(1);
  });

  it('omits aria-value* until measured, and sets them once valueNow/min/max are given', () => {
    const { rerender } = render(<ColumnDivider label="Resize conversation list" testId="divider" {...makeHandlers()} />);
    let divider = screen.getByTestId('divider');
    expect(divider).not.toHaveAttribute('aria-valuenow');

    rerender(<ColumnDivider label="Resize conversation list" testId="divider" valueNow={175} valueMin={40} valueMax={275} {...makeHandlers()} />);
    divider = screen.getByTestId('divider');
    expect(divider).toHaveAttribute('aria-valuenow', '175');
    expect(divider).toHaveAttribute('aria-valuemin', '40');
    expect(divider).toHaveAttribute('aria-valuemax', '275');
  });
});
