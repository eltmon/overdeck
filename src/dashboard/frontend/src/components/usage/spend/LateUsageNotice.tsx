import { useMoneyFormat } from '../../../lib/displayCurrency';

import { longDay, PastCostsNotice } from './PastCostsNotice';

export interface LateUsage { usd: number; from: string; to: string }

/** PAN-7898: the server added usage of subagents that was missing, so the figures of those days have grown. */
export function LateUsageNotice({ added }: { added: LateUsage | null | undefined }) {
  const { formatCost } = useMoneyFormat();
  if (!added || added.usd === 0) return null; // 0: only usage without a price was added
  const { usd, from, to } = added;
  const [first, last] = [longDay(from), longDay(to)];
  return (
    <PastCostsNotice
      storageKey="overdeck:costs-late-usage-closed"
      change={`${from} ${to} ${usd.toFixed(2)}`}
      testId="usage-late-usage-notice"
      title="For subagents, Claude Code wrote the final numbers of a reply only on a later line, and Overdeck had recorded the first. To undo this, run: pan cost remove-late-usage"
    >
      Costs {first === last ? `of ${first}` : `from ${first} to ${last}`} are higher by {formatCost(usd)}: tokens and advisor calls of subagents were missing.
    </PastCostsNotice>
  );
}
