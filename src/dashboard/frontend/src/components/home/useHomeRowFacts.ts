/**
 * PAN-8034 — the agent and the cost that "Show agents and cost" adds to the
 * rows of Home. The cost is the whole cost of the issue, as in the left column.
 * While the columns are off, nothing is asked from the server.
 */
import type { AgentSnapshot } from '@overdeck/contracts';
import { useMoneyFormat } from '../../lib/displayCurrency';
import { useHomeColumns } from '../../lib/homeColumns';
import { useIssueCosts } from '../frame/deck/useIssueCosts';
import { agentLabel } from './advanced/homeLinks';

const UNKNOWN = '—';

export interface HomeRowFacts {
  agent: string;
  cost: string;
}

export type HomeRowFactsOf = (issueId: string | undefined, agent: AgentSnapshot | undefined) => HomeRowFacts;

/** undefined while the columns are off. */
export function useHomeRowFacts(): HomeRowFactsOf | undefined {
  const shown = useHomeColumns((state) => state.shown);
  const { issueCosts } = useIssueCosts({ enabled: shown });
  const { formatCost } = useMoneyFormat();
  if (!shown) return undefined;
  return (issueId, agent) => {
    const cost = issueId ? issueCosts[issueId.toLowerCase()] : undefined;
    return { agent: agentLabel(agent) || UNKNOWN, cost: cost === undefined ? UNKNOWN : formatCost(cost) };
  };
}
