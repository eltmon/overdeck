/** PAN-6033 WI-12 — Advanced Needs you: agent and waiting columns, never truncated. */
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import type { SimpleNeedsYouCard } from '../../../../lib/simple/needsYouCards';
import { renderWithStarts as render } from '../../../simple/__tests__/renderWithStarts';
import { makeActions } from './fixtures';
import { AdvancedNeedsYouSection } from '../AdvancedNeedsYouSection';
import { NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../../../../lib/needsYouPush';

vi.mock('../../../../lib/simple/useSimpleActions', () => ({ useSimpleActions: () => makeActions() }));

afterEach(cleanup);

const NOW = Date.parse('2026-12-04T12:00:00Z');

function card(key: string, since?: string): SimpleNeedsYouCard {
  return {
    item: {
      key,
      kind: 'pending-input',
      title: `Item ${key}`,
      ask: 'Pick one',
      open: vi.fn(),
      ...(since ? { since } : {}),
      subject: { agentId: 'agent-1', source: 'agent', kinds: ['askUserQuestion'], permissionRequestIds: [], since: since ?? '' },
    },
    derivation: undefined,
    card: 'item',
    title: `Item ${key}`,
  };
}

const agents: Record<string, AgentSnapshot> = {
  'agent-1': { id: 'agent-1', status: 'running', role: 'work', runtime: 'claude-code', model: 'fable-5' },
};

describe('AdvancedNeedsYouSection', () => {
  it('shows the agent label and the waiting time', () => {
    render(<AdvancedNeedsYouSection cards={[card('a', new Date(NOW - 8 * 60_000).toISOString())]} agentsById={agents} now={NOW} />);
    const row = screen.getByTestId('advanced-needs-you-row');
    expect(row).toHaveTextContent('work · claude-code · fable-5');
    expect(row).toHaveTextContent('8m ago');
  });

  it('makes the name of a project that could not be checked a button (PAN-7746)', () => {
    useNeedsYouPush.setState({ gaps: { ...NO_ISSUE_STATE_GAPS, unreadable: [{ key: 'orca', name: 'orca' }] } });
    render(<AdvancedNeedsYouSection cards={[]} agentsById={agents} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'orca' }));
    expect(window.location.pathname).toBe('/command-deck/orca');
    useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS });
    window.history.pushState({}, '', '/');
  });

  it('renders every card with no Show more', () => {
    render(<AdvancedNeedsYouSection cards={['a', 'b', 'c', 'd', 'e'].map((k) => card(k))} agentsById={agents} now={NOW} />);
    expect(screen.getAllByTestId('advanced-needs-you-row')).toHaveLength(5);
    expect(screen.queryByRole('button', { name: /^Show/ })).not.toBeInTheDocument();
  });
});
