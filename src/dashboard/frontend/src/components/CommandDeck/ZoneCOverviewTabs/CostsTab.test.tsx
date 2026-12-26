/** PAN-7320: the Costs tab counts sessions, not rows of the per-issue cost answer. */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CostsTab } from './CostsTab';
import type { IssueCostData, SessionCost } from './queries';

const costsResult = vi.hoisted(() => ({
  data: undefined as IssueCostData | undefined,
  isLoading: false,
  isError: false,
}));

vi.mock('./queries', () => ({ useIssueCostsQuery: () => costsResult }));
vi.mock('../../../hooks/useCostStream', () => ({
  useIssueCostStream: () => ({ issueCost: 0, issueEvents: [], isLoading: false, error: null }),
}));
vi.mock('../../usage/OpenInUsageLink', () => ({ OpenInUsageLink: () => null }));

const FIRST = '0f4c1a52-1d7e-4a52-9a1c-6f2b7d9e0a11';
const SECOND = '7b9d2c30-5e6f-4b0a-8c3d-2a1f9e8d7c22';
const THIRD = 'c3a1e8f4-9b2d-4e7a-a5c6-1d8f3b4a6e33';

function row(sessionId: string, agentId: string): SessionCost {
  return { sessionId, agentId, cost: 1, tokenCount: 100 };
}

function renderWith(sessions: SessionCost[]) {
  costsResult.data = { issueId: 'PAN-1', totalCost: 4, totalTokens: 400, sessions, byModel: {} };
  render(<CostsTab issueId="PAN-1" />);
  return screen.getByTestId('costs-tab');
}

describe('CostsTab session count', () => {
  it('counts a session that two agents share once', () => {
    const tab = renderWith([
      row(FIRST, 'agent-pan-1'),
      row(SECOND, 'agent-pan-1'),
      row(THIRD, 'planning-pan-1'),
      row(THIRD, 'agent-pan-1'),
    ]);

    expect(tab).toHaveTextContent('3 sessions');
  });

  it('says "1 session" for one row', () => {
    const tab = renderWith([row(FIRST, 'agent-pan-1')]);

    expect(tab).toHaveTextContent('1 session');
    expect(tab).not.toHaveTextContent('1 sessions');
  });
});
