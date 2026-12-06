/** A USD amount formatted through the display currency (PAN-6010 WI-8). */
import type { MoneyMode } from '@overdeck/contracts';

import { useMoneyFormat } from '../../lib/displayCurrency';

interface MoneyProps {
  usd: number | null | undefined;
  mode?: MoneyMode;
  empty?: string;
  suffix?: string;
  className?: string;
}

export function Money({ usd, mode, empty, suffix, className }: MoneyProps) {
  const { formatCost, moneyTitle } = useMoneyFormat();
  return (
    <span title={moneyTitle(usd)} className={className}>
      {formatCost(usd, { mode, empty })}
      {suffix}
    </span>
  );
}
