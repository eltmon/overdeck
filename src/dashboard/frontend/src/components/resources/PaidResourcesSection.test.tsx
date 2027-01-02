import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaidMachine, PaidResourcesSnapshot } from '../../types';
import { registerDrawerHost } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { PaidResourcesSection } from './PaidResourcesSection';

const openIssue = vi.fn();


const NOW = Date.parse('2026-12-03T12:00:00.000Z');

function machine(overrides: Partial<PaidMachine> & { id: string }): PaidMachine {
  return {
    provider: 'fly-machine',
    name: `machine-${overrides.id}`,
    appName: 'pan-workspaces',
    state: 'started',
    size: 'shared-cpu-2x',
    memoryMb: 2048,
    region: 'iad',
    createdAt: '2026-12-03T09:00:00.000Z',
    owner: { kind: 'issue', id: 'PAN-9' },
    remoteAgentLive: false,
    ownerHasLiveAgent: true,
    usdPerHour: null,
    usdMonthToDate: null,
    ...overrides,
  };
}

function snapshot(overrides: Partial<PaidResourcesSnapshot>): PaidResourcesSnapshot {
  return { machines: [], priceSource: null, error: null, refreshedAt: null, remoteAgents: [], ...overrides };
}

describe('PaidResourcesSection (PAN-5840)', () => {
  let unregister = () => {};
  beforeEach(() => {
    unregister = registerDrawerHost();
    useDashboardStore.setState({ openIssue });
  });
  afterEach(() => { unregister(); openIssue.mockClear(); });

  it('renders nothing for null paid, or for no machines and no error', () => {
    const { container: empty } = render(<PaidResourcesSection paid={null} now={NOW} />);
    expect(empty.innerHTML).toBe('');
    const { container: none } = render(<PaidResourcesSection paid={snapshot({})} now={NOW} />);
    expect(none.innerHTML).toBe('');
  });

  it('renders the read error even with no machines', () => {
    render(<PaidResourcesSection paid={snapshot({ error: 'Fly API 503' })} now={NOW} />);
    expect(screen.getByText("Couldn't read Fly Machines: Fly API 503. Showing the last good list.")).toBeTruthy();
    expect(screen.getByRole('heading', { name: "What you're paying for" })).toBeTruthy();
  });

  it('reads "Running · no live agent" when the owner issue has no live agent', () => {
    render(<PaidResourcesSection paid={snapshot({ machines: [machine({ id: 'm1', ownerHasLiveAgent: false })] })} now={NOW} />);
    expect(screen.getByText('Running · no live agent')).toBeTruthy();
    expect(screen.getByText('shared-cpu-2x · 2 GB')).toBeTruthy();
    expect(screen.getByText('3h ago')).toBeTruthy();
  });

  it('shows "not measured" for null prices and cyan money for a priced machine', () => {
    render(
      <PaidResourcesSection
        paid={snapshot({ machines: [machine({ id: 'm1' }), machine({ id: 'm2', usdPerHour: 0.02, usdMonthToDate: 1.5 })] })}
        now={NOW}
      />,
    );
    expect(screen.getAllByText('not measured').length).toBeGreaterThanOrEqual(2);
    const priced = screen.getAllByText('$0.02/h');
    expect(priced[0]).toHaveClass('text-signal-cost-foreground');
    expect(screen.getByText('(1 not measured)')).toBeTruthy();
  });

  it('shows no month total when no machine has a recorded month (PAN-8473)', () => {
    render(<PaidResourcesSection paid={snapshot({ machines: [machine({ id: 'm1', usdPerHour: 0.02 })] })} now={NOW} />);

    expect(screen.queryByText('$0.00')).toBeNull();
    // The row's month and the total's month.
    expect(screen.getAllByText('not measured')).toHaveLength(2);
  });

  it('has no Stop or Destroy button and opens the owner issue', () => {
    render(
      <PaidResourcesSection
        paid={snapshot({ machines: [machine({ id: 'm1' }), machine({ id: 'm2', owner: { kind: 'linked-machine', id: 'fly-m2' } })] })}
        now={NOW}
      />,
    );
    expect(screen.queryByRole('button', { name: /stop/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /destroy/i })).toBeNull();
    expect(screen.getByText('Linked machine fly-m2')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'PAN-9' }));
    expect(openIssue).toHaveBeenCalledWith('PAN-9', undefined, undefined, undefined);
  });
});
