import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { BacklogPickupCell } from '../BacklogPickupCell';
import { pickupStatus } from '../pickupStatus';

// PAN-6327 WI-9a: the backlog list's one Pickup column.

const NEEDS_RELEASE = pickupStatus({
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: false, objection: false, gate: 'auto',
});

describe('BacklogPickupCell', () => {
  it('shows one badge with the pickup status', () => {
    render(<BacklogPickupCell status={NEEDS_RELEASE} blocksMain={false} />);
    const badges = screen.getAllByTestId('backlog-pickup-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveTextContent('Needs release');
    expect(badges[0]).toHaveAttribute('data-status', 'needsrelease');
    expect(badges[0]).toHaveAttribute('title', 'Not pickable yet: the plan waits for your release.');
    expect(badges[0]).toHaveClass('rounded-[4px]', 'badge-bg-warning', 'text-warning-foreground');
    expect(screen.queryByTestId('backlog-blocks-main-badge')).toBeNull();
  });

  it('adds Blocks main when the label is on', () => {
    render(<BacklogPickupCell status={NEEDS_RELEASE} blocksMain />);
    const blocksMain = screen.getByTestId('backlog-blocks-main-badge');
    expect(blocksMain).toHaveTextContent('Blocks main');
    expect(blocksMain).toHaveClass('badge-bg-destructive', 'text-destructive-foreground');
  });

  it('shows a dash without a status', () => {
    render(<BacklogPickupCell blocksMain />);
    expect(screen.getByTestId('backlog-pickup-cell')).toHaveTextContent('—');
    expect(screen.queryByTestId('backlog-pickup-badge')).toBeNull();
    expect(screen.queryByTestId('backlog-blocks-main-badge')).toBeNull();
  });
});
