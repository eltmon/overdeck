import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BacklogReadyCell } from '../BacklogReadyCell';
import type { PipelineState } from '../BacklogDAG';

function state(overrides: Partial<PipelineState> = {}): PipelineState {
  return {
    ready: false,
    planned: false,
    parked: false,
    vetoed: false,
    blocksMain: false,
    inPipeline: false,
    released: false,
    objection: false,
    gate: 'auto',
    ...overrides,
  };
}

describe('BacklogReadyCell', () => {
  it('renders the ready badge, planned and released chips, and no book chip', () => {
    render(<BacklogReadyCell state={state({ ready: true, planned: true, released: true })} bookMember />);
    expect(screen.getByTestId('backlog-ready-badge')).toHaveTextContent('ready');
    expect(screen.getByTestId('backlog-ready-chip-planned')).toHaveTextContent('planned');
    expect(screen.getByTestId('backlog-ready-chip-released')).toHaveTextContent('released');
    expect(screen.queryByTestId('backlog-ready-chip-book')).toBeNull();
  });

  it('renders a book chip when not released but a book member', () => {
    render(<BacklogReadyCell state={state({ released: false })} bookMember />);
    expect(screen.getByTestId('backlog-ready-chip-book')).toHaveTextContent('book');
    expect(screen.queryByTestId('backlog-ready-chip-released')).toBeNull();
  });

  it('renders parked and vetoed chips', () => {
    render(<BacklogReadyCell state={state({ parked: true, vetoed: true })} bookMember={false} />);
    expect(screen.getByTestId('backlog-ready-chip-parked')).toHaveTextContent('parked');
    expect(screen.getByTestId('backlog-ready-chip-vetoed')).toHaveTextContent('vetoed');
  });

  it('renders a dash and no chips when state is missing, with a tooltip listing every gate as no', () => {
    render(<BacklogReadyCell state={undefined} bookMember={false} />);
    expect(screen.queryByTestId('backlog-ready-badge')).toBeNull();
    const cell = screen.getByTestId('backlog-ready-cell');
    expect(cell).toHaveTextContent('—');
    expect(screen.queryByTestId('backlog-ready-chip-planned')).toBeNull();
    expect(screen.queryByTestId('backlog-ready-chip-released')).toBeNull();
    expect(screen.queryByTestId('backlog-ready-chip-book')).toBeNull();
    expect(screen.queryByTestId('backlog-ready-chip-parked')).toBeNull();
    expect(screen.queryByTestId('backlog-ready-chip-vetoed')).toBeNull();
    expect(cell.title).toBe(
      'Ready label: no · Planned: no · Released: no · Order book: no · Parked: no · Vetoed: no · Objection: no · In pipeline: no',
    );
  });

  it('renders no book chip and a false Order book gate when state is missing, even if bookMember is true', () => {
    render(<BacklogReadyCell state={undefined} bookMember />);
    const cell = screen.getByTestId('backlog-ready-cell');
    expect(cell).toHaveTextContent('—');
    expect(screen.queryByTestId('backlog-ready-chip-book')).toBeNull();
    expect(cell.title).toContain('Order book: no');
  });
});
