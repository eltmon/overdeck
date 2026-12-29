import { useMoneyFormat } from '../../../lib/displayCurrency';

import { longDay, PastCostsNotice } from './PastCostsNotice';

export interface DoubleCounted { usd: number; from: string; to: string }

/** PAN-7841: the server took out replies that had been counted twice, so the figures of those days have shrunk. */
export function DoubleCountedNotice({ corrected }: { corrected: DoubleCounted | null | undefined }) {
  const { formatCost } = useMoneyFormat();
  if (!corrected || corrected.usd === 0) return null; // 0: only entries without a price were taken out
  const { usd, from, to } = corrected;
  const [first, last] = [longDay(from), longDay(to)];
  return (
    <PastCostsNotice
      storageKey="overdeck:costs-double-counted-closed"
      change={`${from} ${to} ${usd.toFixed(2)}`}
      testId="usage-double-counted-notice"
      title="Claude Code writes one reply in several lines, and with models of other providers each line was counted. To undo this, run: pan cost restore-double-counted"
    >
      Costs {first === last ? `of ${first}` : `from ${first} to ${last}`} are lower by {formatCost(usd)}: replies had been counted twice.
    </PastCostsNotice>
  );
}
